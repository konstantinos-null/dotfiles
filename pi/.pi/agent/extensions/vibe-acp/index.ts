/**
 * vibe-acp extension
 *
 * Registers a `vibe` tool that talks to Mistral Vibe (the `vibe-acp` binary)
 * as an ACP (Agent Client Protocol) agent: newline-delimited JSON-RPC 2.0 over
 * the child process's stdio. Validated against vibe-acp 3.1.4 / protocol v1.
 *
 * Actions:
 *   prompt  — send a task; creates a vibe session unless session_id is given
 *             (or `new_session: true`). Reuses the last session by default.
 *   list    — list vibe's stored sessions for a directory
 *   load    — load a stored vibe session (session_id from list)
 *   close   — close a vibe session
 *
 * Permissions: fresh ACP sessions default to vibe's "smart-approve" mode
 * (safe tool calls run unasked, risky ones still prompt). The `mode` param
 * ("ask" | "accept-edits" | "smart-approve" | "auto-approve") overrides it;
 * `auto_approve: true` is sugar for mode "auto-approve". Continued or loaded
 * sessions keep their existing mode unless `mode` is passed explicitly.
 * Permission requests are routed to pi's UI (Allow once / Allow for this
 * session / Always allow / Deny); when no UI is available they are denied
 * (counted in the result).
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { StringEnum } from "@earendil-works/pi-ai";
import { Type, type Static } from "typebox";
import * as path from "node:path";
import {
	AcpClient,
	type PermissionDecision,
	type SessionUpdate,
} from "./acp-client";

const VIBE_PARAMS = Type.Object({
	action: StringEnum(["prompt", "list", "load", "close"] as const),
	prompt: Type.Optional(
		Type.String({
			description:
				"The task/message for vibe (required for action=prompt). Plain text; vibe applies its own system prompt and tools.",
		}),
	),
	session_id: Type.Optional(
		Type.String({
			description:
				"Vibe session id. For prompt: continue that session (omit to reuse the last session, or set new_session: true for a fresh one). For load/close: the target session.",
		}),
	),
	cwd: Type.Optional(
		Type.String({
			description:
				"Working directory for the vibe session. Defaults to the project cwd. Used when creating (prompt/load) or listing sessions.",
		}),
	),
	new_session: Type.Optional(
		Type.Boolean({
			description: "With action=prompt: force a new vibe session instead of reusing the last one.",
		}),
	),
	mode: Type.Optional(
		StringEnum(["ask", "accept-edits", "smart-approve", "auto-approve"] as const, {
			description:
				"Approval policy for the vibe session: 'ask' (confirm every tool call), 'accept-edits' (vibe's classic default), 'smart-approve' (safe calls run unasked, risky ones prompt — default for fresh sessions), 'auto-approve' (run everything unasked). Resumed sessions keep their mode unless this is passed.",
		}),
	),
	auto_approve: Type.Optional(
		Type.Boolean({
			description:
				"Sugar for mode: 'auto-approve' — vibe runs all tools without asking (ignored when mode is also passed). Otherwise permission requests are routed to the user (and denied when headless).",
		}),
	),
	timeout_s: Type.Optional(
		Type.Number({
			description: "Prompt timeout in seconds (default 300, max 1800). Applies to action=prompt.",
		}),
	),
});

type VibeParams = Static<typeof VIBE_PARAMS>;

interface VibeToolCallInfo {
	title?: string;
	kind?: string;
	statuses: string[];
}

interface VibeDetails {
	action: string;
	sessionId?: string;
	cwd?: string;
	stopReason?: string;
	text?: string;
	toolCalls?: VibeToolCallInfo[];
	permissionDenied?: number;
	usage?: Record<string, unknown>;
	cancelled?: boolean;
}

interface ActiveSession {
	sessionId: string;
	cwd: string;
}

interface ToolUi {
	hasUI: boolean;
	select: (title: string, options: string[]) => Promise<string | undefined>;
}

/** Per-turn state collected from session/update notifications. */
class TurnCollector {
	text: string[] = [];
	toolCalls = new Map<string, VibeToolCallInfo>();
	permissionDenied = 0;
	usage: Record<string, unknown> | undefined;

	record(update: SessionUpdate): string | null {
		// Returns a short event line for streaming
		switch (update.sessionUpdate) {
			case "agent_message_chunk": {
				const content = update.content as { type?: string; text?: string } | undefined;
				if (content?.type === "text" && content.text) {
					this.text.push(content.text);
				}
				return null;
			}
			case "tool_call": {
				const id = update.toolCallId as string | undefined;
				if (!id) return null;
				const status = (update.status as { type?: string } | undefined)?.type ?? "pending";
				this.toolCalls.set(id, {
					title: update.title as string | undefined,
					kind: update.kind as string | undefined,
					statuses: [status],
				});
				return `tool: ${update.title ?? id} [${status}]`;
			}
			case "tool_call_update": {
				const id = update.toolCallId as string | undefined;
				if (!id) return null;
				const status = (update.status as { type?: string } | undefined)?.type;
				const existing = this.toolCalls.get(id) ?? { statuses: [] };
				if (typeof update.title === "string") existing.title = update.title;
				if (typeof update.kind === "string") existing.kind = update.kind;
				if (status) existing.statuses.push(status);
				this.toolCalls.set(id, existing);
				return status ? `tool: ${existing.title ?? id} [${status}]` : null;
			}
			case "usage_update": {
				const { used, size } = update as { used?: number; size?: number };
				this.usage = { contextUsed: used, contextSize: size };
				return null;
			}
			default:
				return null;
		}
	}

	get toolCallList(): VibeToolCallInfo[] {
		return [...this.toolCalls.values()];
	}

	get finalStatuses(): { title: string; kind: string; status: string }[] {
		return this.toolCallList.map((tc) => ({
			title: tc.title ?? "(untitled)",
			kind: tc.kind ?? "?",
			status: tc.statuses[tc.statuses.length - 1] ?? "unknown",
		}));
	}
}

export default function vibeAcpExtension(pi: ExtensionAPI) {
	// --- shared state (tool runs sequentially, one at a time) ---
	let client: AcpClient | null = null;
	let currentSession: ActiveSession | null = null;
	let collector: TurnCollector | null = null;
	let activeUi: ToolUi | null = null;

	const DEFAULT_TIMEOUT_S = 300;
	const MAX_TIMEOUT_S = 1800;

	async function ensureClient(): Promise<AcpClient> {
		if (client?.isRunning) return client;
		const command = process.env.VIBE_ACP_COMMAND ?? "vibe-acp";
		client = new AcpClient(command, [], {
			onUpdate: (update) => {
				if (!collector) return;
				const event = collector.record(update);
				if (event) streamState(event);
			},
			onPermission: async (request) => {
				const ui = activeUi;
				if (!ui?.hasUI) {
					if (collector) collector.permissionDenied++;
					return { outcome: { outcome: "cancelled" } } as PermissionDecision;
				}

				const title =
					collector?.toolCalls.get(request.toolCall.toolCallId ?? "")?.title ??
					request.toolCall.title ??
					request.toolCall.kind ??
					request.toolCall.toolCallId ??
					"a tool call";

				const labels = ["Allow once", "Allow for this session", "Always allow", "Deny"];
				const choice = await ui.select(`vibe wants permission to run: ${title}`, labels);
				return routePermission(request, choice);
			},
			onWarning: (message) => {
				// Visible in the TUI transcript as an extension error line if unhandled.
				// Keep quiet in normal operation; store for diagnostics instead.
				lastWarnings.push(message);
			},
		});
		await client.start();
		return client;
	}

	const lastWarnings: string[] = [];
	let streamUpdate: ((update: { content: { type: "text"; text: string }[]; details: VibeDetails }) => void) | null =
		null;
	let lastStreamAt = 0;

	function streamState(event?: string): void {
		if (!streamUpdate || !collector) return;
		const now = Date.now();
		if (event && now - lastStreamAt < 250) return; // throttle text churn
		lastStreamAt = now;
		const text = collector.text.join("");
		const tail = event ? `${event}\n${text.slice(-400)}` : text.slice(-400) || "(waiting for vibe...)";
		streamUpdate({
			content: [{ type: "text", text: tail }],
			details: {
				action: "prompt",
				text,
				toolCalls: collector.toolCallList,
				permissionDenied: collector.permissionDenied,
			},
		});
	}

	function resolveCwd(params: VibeParams, ctxCwd: string): string {
		return params.cwd ? path.resolve(ctxCwd, params.cwd) : ctxCwd;
	}

	async function createSession(ac: AcpClient, cwd: string): Promise<string> {
		const response = await ac.request("session/new", { cwd, mcpServers: [] });
		if (response.error) throw new Error(`session/new failed: ${response.error.message}`);
		const sessionId = response.result?.sessionId;
		if (!sessionId) throw new Error("session/new returned no sessionId");
		return sessionId as string;
	}

	async function applyMode(ac: AcpClient, sessionId: string, modeId: string): Promise<void> {
		const response = await ac.request("session/set_mode", {
			sessionId,
			modeId,
		});
		if (response.error) {
			throw new Error(`session/set_mode(${modeId}) failed: ${response.error.message}`);
		}
	}

	pi.registerTool({
		name: "vibe",
		label: "Vibe (ACP)",
		description:
			"Interact with Mistral Vibe (vibe-acp) as an external agent. Actions: prompt (send a task; vibe uses its own models and tools), list (vibe's stored sessions), load (resume a stored vibe session), close. Sessions persist in vibe; pass session_id back to continue a conversation or run with new_session. Fresh ACP sessions default to smart-approve (safe tool calls run without asking; risky ones still prompt) — pass mode to override, e.g. mode: 'ask'.",
		promptSnippet:
			"Delegate a task to the Mistral Vibe coding agent: it runs with its own tools in a real session that can be continued via ACP",
		promptGuidelines: [
			"Use the vibe tool when the user asks for a second opinion or delegation to Mistral Vibe; pass the full task as the prompt argument.",
			"When several vibe prompts belong to the same task, reuse the session_id returned by the previous vibe call instead of starting fresh sessions.",
			"Fresh ACP sessions run with smart-approve by default: safe tool calls run unasked while risky ones still prompt the user. Only use auto-approve (mode: 'auto-approve' or auto_approve: true) when the user asked for unattended execution; pass mode: 'ask' to be asked for everything.",
		],
		parameters: VIBE_PARAMS,
		executionMode: "sequential",

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			activeUi = {
				hasUI: Boolean(ctx?.hasUI),
				select: (title, options) => ctx.ui.select(title, options),
			};
			try {
				switch (params.action) {
					case "prompt":
						return await runPrompt(params, signal, onUpdate, ctx.cwd);
					case "list":
						return await runList(params, ctx.cwd);
					case "load":
						return await runLoad(params, ctx.cwd);
					case "close":
						return await runClose(params);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				const stderr = client?.stderrTailText;
				const hint = stderr ? `\n\nvibe-acp stderr tail:\n${stderr.slice(-800)}` : "";
				return {
					isError: true,
					content: [{ type: "text", text: `vibe tool error: ${message}${hint}` }],
					details: { action: params.action } as VibeDetails,
				};
			} finally {
				activeUi = null;
				streamUpdate = null;
				collector = null;
			}
		},
	});

	/** Map a user's permission-dialog choice to an option vibe offered. */
	function routePermission(
		request: { options: { optionId: string; kind: string }[] },
		choice: string | undefined,
	): PermissionDecision {
		const deny = () => {
			if (collector) collector.permissionDenied++;
			const reject = request.options.find((o) => o.kind === "reject_once");
			return reject
				? ({ outcome: { outcome: "selected", optionId: reject.optionId } } as PermissionDecision)
				: { outcome: { outcome: "cancelled" } };
		};
		if (choice === undefined || choice === "Deny") return deny();
		const pick = (kind: string, permanent = false) =>
			request.options.find(
					(o) => o.kind === kind && o.optionId.includes("permanent") === permanent,
			) ?? request.options.find((o) => o.kind === kind);

		let option: { optionId: string } | undefined;
		if (choice === "Allow once") option = pick("allow_once");
		else if (choice === "Allow for this session") option = pick("allow_always", false);
		else if (choice === "Always allow") option = pick("allow_always", true) ?? pick("allow_always");

		if (!option) return deny();
		return { outcome: { outcome: "selected", optionId: option.optionId } };
	}

	async function runPrompt(
		params: VibeParams & { prompt?: string },
		signal: AbortSignal | undefined,
		onUpdate: ((u: { content: { type: "text"; text: string }[]; details: VibeDetails }) => void) | undefined,
		ctxCwd: string,
	) {
		if (!params.prompt) {
			return {
				isError: true,
				content: [{ type: "text", text: "vibe prompt action requires the `prompt` argument." }],
				details: { action: "prompt" } as VibeDetails,
			};
		}

		const ac = await ensureClient();
		const cwd = resolveCwd(params, ctxCwd);

		// Determine the target session.
		let sessionId: string | undefined = params.session_id;
		let freshSession = false;
		if (params.new_session) {
			if (sessionId) throw new Error("Cannot combine new_session with session_id; pick one.");
			sessionId = undefined;
		}
		if (!sessionId) {
			if (currentSession) {
				if (currentSession.cwd !== cwd) throw new Error(
					`The active vibe session was created with cwd ${currentSession.cwd}; pass new_session: true to start one in ${cwd}.`,
				);
				sessionId = currentSession.sessionId;
			} else {
				sessionId = await createSession(ac, cwd);
				currentSession = { sessionId, cwd };
				freshSession = true;
			}
		} else if (!currentSession || currentSession.sessionId !== sessionId) {
			// Continuation of a known session id: adopt it. If the id is not valid for
			// the running vibe-acp process, session/prompt below surfaces the error.
			currentSession = { sessionId, cwd };
		}

		// Approval mode: fresh sessions default to smart-approve; existing sessions
		// keep their mode unless it is passed explicitly. `mode` wins over the
		// auto_approve sugar.
		const requestedMode = params.mode ?? (params.auto_approve ? "auto-approve" : undefined);
		if (requestedMode !== undefined || freshSession) {
			await applyMode(ac, sessionId, requestedMode ?? "smart-approve");
		}

		if (signal?.aborted) {
			return {
				content: [{ type: "text", text: "vibe prompt cancelled before it was sent." }],
				details: { action: "prompt", sessionId, cancelled: true } as VibeDetails,
			};
		}

		// Reset per-turn collector and wire streaming.
		collector = new TurnCollector();
		lastStreamAt = 0;
		streamUpdate = onUpdate ?? null;

		const timeout = Math.min(Math.max(params.timeout_s ?? DEFAULT_TIMEOUT_S, 10), MAX_TIMEOUT_S);
		const { id: requestId, response } = ac.requestCancellable(
			"session/prompt",
			{ sessionId, prompt: [{ type: "text", text: params.prompt }] },
			timeout * 1000,
		);
		const onAbort = () => ac.cancel(requestId);
		signal?.addEventListener("abort", onAbort);

		let result: Awaited<typeof response>;
		try {
			result = await response;
		} finally {
			signal?.removeEventListener("abort", onAbort);
			streamUpdate = null;
		}
		if (result.error) throw new Error(`session/prompt failed: ${result.error.message}`);

		const data = result.result ?? {};
		const stopReason: string = data.stopReason ?? "unknown";
		const usage: Record<string, unknown> | undefined = data.usage ?? collector.usage;
		const text = collector.text.join("");
		const toolCalls = collector.finalStatuses;
		const denied = collector.permissionDenied;
		const hadUI = Boolean(activeUi?.hasUI);
		const deniedNote =
			denied > 0
				? `\n\n${denied} permission request(s) were denied` +
				  (hadUI
					? "."
					: " because no interactive UI was available — pass auto_approve: true for unattended runs.")
				: "";
		const cancelledNote = stopReason === "cancelled" ? "\nThe prompt run was cancelled." : "";

		const lines: string[] = [text || "(vibe returned no message text)"];
		if (toolCalls.length > 0) {
			lines.push("", "Tool calls:");
			for (const tc of toolCalls.slice(0, 30)) lines.push(`- [${tc.kind}] ${tc.title} — ${tc.status}`);
		}
		lines.push(
			"",
			`stopReason: ${stopReason}${formatUsage(usage)}`,
		);
		if (deniedNote) lines.push("", deniedNote.trim());
		if (cancelledNote) lines.push("", cancelledNote.trim());
		lines.push(`Vibe session id: ${sessionId} — pass it as session_id to continue this conversation.`);

		return {
			content: [{ type: "text", text: lines.join("\n") }],
			details: {
				action: "prompt",
				sessionId,
				cwd,
				stopReason,
				text,
				toolCalls: collector.toolCallList,
				permissionDenied: denied,
				usage,
				cancelled: stopReason === "cancelled",
			} as VibeDetails,
			isError: stopReason === "refusal",
		};
	}

	/** Format end-of-turn usage stats for the result footer. */
	function formatUsage(usage: Record<string, unknown> | undefined): string {
		if (!usage) return "";
		const get = (key: string) => {
			const value = usage[key];
			return typeof value === "number" ? value : undefined;
		};
		const tokens = get("totalTokens");
		const ctxUsed = get("contextUsed");
		const parts: string[] = [];
		if (tokens !== undefined) parts.push(`tokens: ${tokens.toLocaleString()}`);
		if (ctxUsed !== undefined) parts.push(`vibe context: ${ctxUsed.toLocaleString()}`);
		return parts.length > 0 ? `, ${parts.join(", ")}` : "";
	}

	async function runList(params: VibeParams, ctxCwd: string): Promise<any> {
		const ac = await ensureClient();
		const cwd = resolveCwd(params, ctxCwd);
		const response = await ac.request("session/list", { cwd });
		if (response.error) throw new Error(`session/list failed: ${response.error.message}`);
		const sessions = (response.result?.sessions ?? []) as Record<string, any>[];
		if (sessions.length === 0) {
			return {
				content: [{ type: "text", text: `No stored vibe sessions found for ${cwd}.` }],
				details: { action: "list", cwd, toolCalls: [] } as VibeDetails,
			};
		}
		const lines = sessions.map((s, i) => {
			const when = s.updatedAt ?? s.timestamp ?? "";
			const title = s.title ?? s.name ?? "";
			return `${i + 1}. ${s.sessionId}${title ? ` — ${title}` : ""}${when ? ` (${when})` : ""}`;
		});
		return {
			content: [
				{
					type: "text",
					text: `Stored vibe sessions (${cwd}):\n${lines.join("\n")}\n\nUse action=load with session_id to resume one.`,
				},
			],
			details: { action: "list", cwd, toolCalls: [] } as VibeDetails,
		};
	}

	async function runLoad(params: VibeParams, ctxCwd: string): Promise<any> {
		if (!params.session_id) {
			return {
				isError: true,
				content: [{ type: "text", text: "vibe load action requires session_id (from action=list)." }],
				details: { action: "load", toolCalls: [] } as VibeDetails,
			};
		}
		const ac = await ensureClient();
		const cwd = resolveCwd(params, ctxCwd);
		const response = await ac.request("session/load", {
			sessionId: params.session_id,
			cwd,
			mcpServers: [],
		});
		if (response.error) throw new Error(`session/load failed: ${response.error.message}`);
		const sessionId: string = response.result?.sessionId ?? params.session_id;
		currentSession = { sessionId, cwd };
		// Leave the loaded session's mode untouched unless explicitly requested;
		// `mode` wins over the auto_approve sugar.
		const requestedMode = params.mode ?? (params.auto_approve ? "auto-approve" : undefined);
		if (requestedMode !== undefined) await applyMode(ac, sessionId, requestedMode);
		return {
			content: [
				{
					type: "text",
					text: `Loaded vibe session ${sessionId} (cwd: ${cwd}). Continue with action=prompt and pass session_id.`,
				},
			],
			details: { action: "load", sessionId, cwd, toolCalls: [] } as VibeDetails,
		};
	}

	async function runClose(params: VibeParams): Promise<any> {
		if (!params.session_id) {
			return {
				isError: true,
				content: [{ type: "text", text: "vibe close action requires session_id." }],
				details: { action: "close", toolCalls: [] } as VibeDetails,
			};
		}
		const ac = await ensureClient();
		const response = await ac.request("session/close", { sessionId: params.session_id });
		if (response.error) throw new Error(`session/close failed: ${response.error.message}`);
		if (currentSession?.sessionId === params.session_id) currentSession = null;
		return {
			content: [{ type: "text", text: `Closed vibe session ${params.session_id}.` }],
			details: { action: "close", sessionId: params.session_id, toolCalls: [] } as VibeDetails,
		};
	}

	pi.on("session_shutdown", () => {
		client?.close();
		client = null;
	});
}
