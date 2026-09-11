/**
 * MCP HTTP Bridge Extension
 *
 * Loads MCP server config from `~/.pi/agent/mcp-servers.json`, discovers tools
 * from each `streamable-http` server, and registers them as pi tools so the
 * LLM can call them. No SDK dependency: streamable HTTP is plain JSON-RPC 2.0
 * over POST.
 *
 * Config file format (~/.pi/agent/mcp-servers.json):
 * {
 *   "server-name": {
 *     "transport": "streamable-http",
 *     "url": "http://host:port/mcp?token=..."
 *   },
 *   ...
 * }
 *
 * Only `streamable-http` is supported. Stdio servers are not handled here.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

type McpServerConfig = {
	transport: "streamable-http";
	url: string;
	headers?: Record<string, string>;
};

type McpConfig = Record<string, McpServerConfig>;

type JsonRpcRequest = {
	jsonrpc: "2.0";
	id: number;
	method: string;
	params?: Record<string, unknown>;
};

type JsonRpcResponse = {
	jsonrpc: "2.0";
	id: number;
	result?: unknown;
	error?: { code: number; message: string; data?: unknown };
};

type McpTool = {
	name: string;
	description?: string;
	inputSchema?: { type: string; properties?: Record<string, unknown>; required?: string[] };
};

type McpToolCallResult = {
	content?: Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
	isError?: boolean;
};

const CONFIG_PATH = join(homedir(), ".pi", "agent", "mcp-servers.json");

function loadConfig(): McpConfig {
	try {
		const raw = readFileSync(CONFIG_PATH, "utf8");
		const parsed = JSON.parse(raw) as McpConfig;
		if (!parsed || typeof parsed !== "object") return {};
		// Filter to streamable-http only.
		const out: McpConfig = {};
		for (const [name, cfg] of Object.entries(parsed)) {
			if (cfg && cfg.transport === "streamable-http" && cfg.url) {
				out[name] = cfg;
			}
		}
		return out;
	} catch {
		return {};
	}
}

// Minimal MCP streamable-HTTP client.
// Per the 2025-03-26 spec, the server may return a `Mcp-Session-Id` header
// after initialize; we send it back on subsequent requests. We also accept
// `application/json` (single response) responses.
class McpHttpClient {
	private idCounter = 0;
	private sessionId: string | undefined;
	private readonly url: string;
	private readonly headers: Record<string, string>;

	constructor(cfg: McpServerConfig) {
		this.url = cfg.url;
		this.headers = {
			"Content-Type": "application/json",
			Accept: "application/json, text/event-stream",
			...(cfg.headers ?? {}),
		};
	}

	private nextId(): number {
		return ++this.idCounter;
	}

	private async rpc(method: string, params?: Record<string, unknown>): Promise<unknown> {
		const req: JsonRpcRequest = {
			jsonrpc: "2.0",
			id: this.nextId(),
			method,
			params,
		};

		const res = await fetch(this.url, {
			method: "POST",
			headers: this.sessionId ? { ...this.headers, "Mcp-Session-Id": this.sessionId } : this.headers,
			body: JSON.stringify(req),
		});

		if (!res.ok) {
			throw new Error(`MCP HTTP ${res.status}: ${await res.text().catch(() => res.statusText)}`);
		}

		// Capture session id if provided.
		const sid = res.headers.get("mcp-session-id");
		if (sid) this.sessionId = sid;

		// Streamable HTTP may respond as application/json (single result) or
		// text/event-stream (SSE with one event). Handle both.
		const contentType = res.headers.get("content-type") ?? "";
		let payload: unknown;
		if (contentType.includes("text/event-stream")) {
			payload = await this.readSseResponse(res);
		} else {
			payload = await res.json();
		}

		const json = payload as JsonRpcResponse;
		if (json.error) {
			throw new Error(`MCP error ${json.error.code}: ${json.error.message}`);
		}
		return json.result;
	}

	private async readSseResponse(res: Response): Promise<JsonRpcResponse> {
		// Parse a single SSE stream for the first `data:` line holding JSON-RPC.
		const text = await res.text();
		for (const line of text.split("\n")) {
			const trimmed = line.trim();
			if (trimmed.startsWith("data:")) {
				const data = trimmed.slice(5).trim();
				if (data) return JSON.parse(data) as JsonRpcResponse;
			}
		}
		throw new Error("MCP SSE response had no data line");
	}

	async initialize(): Promise<void> {
		await this.rpc("initialize", {
			protocolVersion: "2025-03-26",
			capabilities: {},
			clientInfo: { name: "pi-coding-agent", version: "1" },
		});
		// Per spec, send initialized notification. We don't expect a result.
		// Best-effort; ignore failures.
		try {
			await fetch(this.url, {
				method: "POST",
				headers: { ...this.headers, ...(this.sessionId ? { "Mcp-Session-Id": this.sessionId } : {}) },
				body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
			});
		} catch {
			/* ignore */
		}
	}

	async listTools(): Promise<McpTool[]> {
		const result = (await this.rpc("tools/list")) as { tools?: McpTool[] };
		return result.tools ?? [];
	}

	async callTool(name: string, args: Record<string, unknown>): Promise<McpToolCallResult> {
		return (await this.rpc("tools/call", { name, arguments: args })) as McpToolCallResult;
	}
}

// Pass the server's JSON Schema through to pi as the tool parameter schema.
// We keep the no-deps stance: pi.registerTool accepts a typebox/JSON Schema
// object, so we hand it the MCP server's inputSchema verbatim. We also append
// a human-readable summary into the description so the LLM gets a plain-text
// hint alongside the structured schema.
function passThroughSchema(schema?: McpTool["inputSchema"]): object {
	if (!schema || typeof schema !== "object") {
		return { type: "object", additionalProperties: true };
	}
	return schema;
}

// Flatten MCP tool result content blocks into a single text content array
// for pi. Non-text blocks (images, etc.) are surfaced as a JSON summary so
// nothing is silently dropped.
function toPiContent(result: McpToolCallResult) {
	const content = (result.content ?? []).map((block) => {
		if (block.type === "text" && typeof block.text === "string") {
			return { type: "text" as const, text: block.text };
		}
		return { type: "text" as const, text: `[${block.type} block: ${JSON.stringify({ data: block.data, mimeType: block.mimeType })}]` };
	});
	if (content.length === 0) content.push({ type: "text", text: "(no content)" });
	return content;
}

export default async function (pi: ExtensionAPI) {
	const config = loadConfig();
	const serverNames = Object.keys(config);
	if (serverNames.length === 0) {
		pi.on("session_start", async (_e, ctx) => {
			if (ctx.hasUI) ctx.ui.notify("mcp-bridge: no servers in ~/.pi/agent/mcp-servers.json", "info");
		});
		return;
	}

	// One client per server, initialized lazily on session_start.
	const clients = new Map<string, McpHttpClient>();

	const ensureClient = async (name: string): Promise<McpHttpClient> => {
		let client = clients.get(name);
		if (!client) {
			client = new McpHttpClient(config[name]);
			clients.set(name, client);
		}
		return client;
	};

	pi.on("session_start", async (_event, ctx) => {
		for (const name of serverNames) {
			try {
				const client = await ensureClient(name);
				await client.initialize();
				const tools = await client.listTools();
				let count = 0;
				for (const tool of tools) {
					const fullName = name === "default" ? tool.name : `${name}__${tool.name}`;
					pi.registerTool({
						name: fullName,
						label: tool.name,
						description: tool.description ?? "(no description)",
						parameters: passThroughSchema(tool.inputSchema) as never,
						async execute(_toolCallId, params, _signal, _onUpdate, _ectx) {
							try {
								const result = await client.callTool(tool.name, (params ?? {}) as Record<string, unknown>);
								return {
									content: toPiContent(result),
									details: { mcpServer: name, mcpTool: tool.name, isError: result.isError === true },
								};
							} catch (err) {
								return {
									content: [{ type: "text", text: `MCP call failed: ${(err as Error).message}` }],
									details: { mcpServer: name, mcpTool: tool.name, isError: true },
								};
							}
						},
					});
					count++;
				}
				if (ctx.hasUI) ctx.ui.notify(`mcp-bridge: ${name} → ${count} tools`, "info");
			} catch (err) {
				if (ctx.hasUI) ctx.ui.notify(`mcp-bridge: ${name} failed: ${(err as Error).message}`, "error");
			}
		}
	});

	pi.on("session_shutdown", () => {
		// HTTP clients are stateless; just drop references. Session id is
		// server-issued and won't be reused after a new session_start.
		clients.clear();
	});
}
