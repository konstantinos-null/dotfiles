/**
 * Minimal ACP (Agent Client Protocol) client: newline-delimited JSON-RPC 2.0
 * over a vibe-acp child process's stdio.
 *
 * Validated against vibe-acp 3.1.4 (agent_client_protocol 0.11, protocol v1).
 */

import { spawn, type ChildProcess } from "node:child_process";
import { createInterface } from "node:readline";

export interface PermissionOption {
	optionId: string;
	name: string;
	kind: string;
}

export interface PermissionRequest {
	sessionId: string;
	toolCall: {
		toolCallId?: string;
		title?: string;
		kind?: string;
		rawInput?: unknown;
		[key: string]: unknown;
	};
	options: PermissionOption[];
}

export type PermissionDecision =
	| { outcome: { outcome: "selected"; optionId: string } }
	| { outcome: { outcome: "cancelled" } };

export interface SessionUpdate {
	sessionUpdate: string;
	[key: string]: unknown;
}

export interface AcpClientCallbacks {
	/** Streamed session/update payloads (agent chunks, tool calls, usage...). */
	onUpdate?: (update: SessionUpdate) => void;
	/** The agent asks permission for a tool call; resolve with the user's decision. */
	onPermission?: (request: PermissionRequest) => Promise<PermissionDecision>;
	/** Non-fatal protocol surprises, for diagnostics. */
	onWarning?: (message: string) => void;
}

interface Pending {
	resolve: (value: any) => void;
	reject: (error: Error) => void;
	timer: ReturnType<typeof setTimeout>;
	method: string;
}

/** Response envelope from request(): either the JSON-RPC result or an error. */
export interface AcpResponse {
	result?: any;
	error?: { code: number; message: string; data?: any };
}

export class AcpClient {
	private proc: ChildProcess | null = null;
	private pending = new Map<number, Pending>();
	private nextId = 1;
	private stderrTail: string[] = [];
	private closed = false;

	constructor(
		private readonly command: string,
		private readonly args: string[],
		private readonly callbacks: AcpClientCallbacks = {},
	) {}

	/** Last ~4 KiB of the child process's stderr, for error messages. */
	get stderrTailText(): string {
		return this.stderrTail.join("");
	}

	get isRunning(): boolean {
		return this.proc !== null && !this.closed && this.proc.exitCode === null && !this.proc.killed;
	}

	/**
	 * Spawn the child process and run the ACP initialize handshake.
	 * Safe to call multiple times; only the first call has an effect.
	 */
	async start(): Promise<void> {
		if (this.isRunning || this.closed) return;

		let proc: ChildProcess;
		try {
			proc = spawn(this.command, this.args, {
				stdio: ["pipe", "pipe", "pipe"],
				env: process.env,
			});
		} catch (error) {
			throw new Error(
				`Failed to spawn ${this.command}: ${error instanceof Error ? error.message : String(error)}`,
			);
		}
		this.proc = proc;

		proc.stdin?.on("error", (error) => {
			this.callbacks.onWarning?.(`stdin write failed: ${error.message}`);
		});

		proc.stderr?.setEncoding("utf8");
		proc.stderr?.on("data", (chunk: string) => {
			this.stderrTail.push(chunk);
			if (this.stderrTail.length > 40) this.stderrTail.shift();
		});

		proc.once("exit", (code, signal) => {
			// Fail everything still in flight; nothing more can come back.
			const cause = `vibe-acp process exited (code=${code}, signal=${signal ?? "none"})`;
			for (const pending of this.pending.values()) {
				clearTimeout(pending.timer);
				pending.reject(new Error(cause));
			}
			this.pending.clear();
			if (!this.closed) {
				this.proc = null;
				this.callbacks.onWarning?.(cause);
			}
		});

		createInterface({ input: proc.stdout }).on("line", (line) => this.handleLine(line));

		await this.request("initialize", {
			protocolVersion: 1,
			clientCapabilities: {
				fs: { readTextFile: false, writeTextFile: false },
			},
			clientInfo: {
				name: "pi-vibe-acp-extension",
				title: "Pi vibe-acp extension",
				version: "1.0.0",
			},
		});
	}

	/** Send a JSON-RPC request and await its response. Throws on timeout or process exit. */
	request(method: string, params: unknown, timeoutMs = 600_000): Promise<AcpResponse> {
		const id = this.nextId++;
		return new Promise<AcpResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`ACP request timed out after ${Math.round(timeoutMs / 1000)}s: ${method}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer, method });
			this.write({ jsonrpc: "2.0", id, method, params });
		}).catch((error) => {
			const pending = this.pending.get(id);
			if (pending) {
				clearTimeout(pending.timer);
				this.pending.delete(id);
			}
			throw error;
		}) as Promise<AcpResponse>;
	}

	/** Send a JSON-RPC request, resolving with its id so it can be cancelled. */
	requestCancellable(
		method: string,
		params: unknown,
		timeoutMs = 600_000,
	): { id: number; response: Promise<AcpResponse> } {
		const id = this.nextId++;
		const response = new Promise<AcpResponse>((resolve, reject) => {
			const timer = setTimeout(() => {
				this.pending.delete(id);
				reject(new Error(`ACP request timed out after ${Math.round(timeoutMs / 1000)}s: ${method}`));
			}, timeoutMs);
			this.pending.set(id, { resolve, reject, timer, method });
			this.write({ jsonrpc: "2.0", id, method, params });
		});
		return { id, response };
	}

	/** Ask the agent to cancel an in-flight request (fire and forget). */
	cancel(requestId: number): void {
		// Per ACP: session/cancel is a notification carrying the target requestId.
		this.write({ jsonrpc: "2.0", method: "session/cancel", params: { requestId } });
	}

	/** Respond to a server-initiated request. */
	respond(id: number | string, result: unknown): void {
		this.write({ jsonrpc: "2.0", id, result });
	}

	/** Reject a server-initiated request. */
	respondError(id: number | string, code: number, message: string): void {
		this.write({ jsonrpc: "2.0", id, error: { code, message } });
	}

	/** Terminate the child process. Idempotent. */
	close(): void {
		this.closed = true;
		const proc = this.proc;
		this.proc = null;
		if (!proc) return;
		try {
			proc.stdin?.end();
			proc.kill("SIGTERM");
			const killer = setTimeout(() => proc.kill("SIGKILL"), 5000);
			proc.once("exit", () => clearTimeout(killer));
		} catch {
			// best effort only
		}
	}

	private write(message: unknown): void {
		const stdin = this.proc?.stdin;
		if (!stdin || this.closed || !this.isRunning) {
			throw new Error("vibe-acp process is not running");
		};
		stdin.write(JSON.stringify(message) + "\n");
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;
		let message: any;
		try {
			message = JSON.parse(trimmed);
		} catch {
			this.callbacks.onWarning?.(`Unparseable line from vibe-acp: ${trimmed.slice(0, 200)}`);
			return;
		}

		const method = message?.method;
		const id = message?.id;

		if (method !== undefined && id !== undefined) {
			// A request from the agent to us.
			void this.handleServerRequest(message);
			return;
		}
		if (method !== undefined) {
			// A notification from the agent.
			if (method === "session/update") {
				const update = message?.params?.update;
				if (update && typeof update === "object") {
					this.callbacks.onUpdate?.(update as SessionUpdate);
				}
				return;
			}
			this.callbacks.onWarning?.(`Notification from vibe-acp: ${method}`);
			return;
		}
		if (id !== undefined) {
			// A response to one of our requests.
			const pending = this.pending.get(id);
			if (!pending) return;
			clearTimeout(pending.timer);
			this.pending.delete(id);
			pending.resolve({ result: message.result, error: message.error });
		}
	}

	private async handleServerRequest(message: any): Promise<void> {
		const method: string = message.method;
		const id: number | string = message.id;

		if (method === "session/request_permission") {
			const params = message.params ?? {};
			const request: PermissionRequest = {
				sessionId: params.sessionId,
				toolCall: params.toolCall ?? {},
				options: Array.isArray(params.options) ? params.options : [],
			};
			try {
				const decision = this.callbacks.onPermission
					? await this.callbacks.onPermission(request)
					: { outcome: { outcome: "cancelled" } };
				this.respond(id, decision as unknown as Record<string, unknown>);
			} catch (error) {
				this.callbacks.onWarning?.(
					`Permission prompt failed: ${error instanceof Error ? error.message : String(error)}`,
				);
				this.respond(id, { outcome: { outcome: "cancelled" } });
			}
			return;
		}

		// We declare no fs/elicitation/terminal/mcp client capabilities, so anything
		// else the agent asks for is genuinely unsupported.
		this.callbacks.onWarning?.(`Unsupported request from vibe-acp: ${method}`);
		this.respondError(id, -32601, `Client does not support ${method}`);
	}
}
