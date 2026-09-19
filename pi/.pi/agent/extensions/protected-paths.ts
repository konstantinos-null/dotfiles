/**
 * Protected Paths Extension
 *
 * Blocks access to protected paths. Most patterns block read/write/edit, but
 * some (like node_modules/) only block write/edit so the agent can still read
 * its own installed packages and docs. Also intercepts common bash commands
 * that would read protected files (cat, less, head, tail, grep, etc.).
 *
 * Edit the arrays below to customize.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
	// Substring patterns matched against the raw tool input path.
	// `blockRead: false` makes a pattern write/edit-only (reads allowed).
	const protectedPaths: { pattern: string; blockRead?: boolean }[] = [
		{ pattern: ".env" }, // matches .env, .env.local, .env.production, etc.
		{ pattern: ".git/" }, // git internals
		{ pattern: "node_modules/", blockRead: false }, // protect writes only
		{ pattern: "secrets/" },
		{ pattern: ".secrets/" },
		{ pattern: ".bash_secrets" }, // shell secrets file (sourced by .bashrc)
		{ pattern: "auth.json" }, // pi's own auth tokens (~/.pi/agent/auth.json)
	];

	// Filename patterns for secret-like files. Matched against the full path
	// via regex test, so use .*$ for extensions or anchor as needed.
	const secretPatterns: RegExp[] = [
		/\.secret$/i,
		/credentials/i,
		/\.pem$/i,
		/\.key$/i,
		/\.p12$/i,
		/\.pfx$/i,
		/id_rsa/i,
		/id_ed25519/i,
		/id_ecdsa/i,
		/id_dsa/i,
		/\.pkk$/i,
	];

	const matchProtected = (path: string): { hit: string; blockRead: boolean } | null => {
		if (!path) return null;
		for (const { pattern, blockRead } of protectedPaths) {
			if (path.includes(pattern)) return { hit: pattern, blockRead: blockRead ?? true };
		}
		if (secretPatterns.some((p) => p.test(path))) return { hit: path, blockRead: true };
		return null;
	};

	const isReadBlocked = (path: string): boolean => {
		const m = matchProtected(path);
		return !!m && m.blockRead;
	};

	const isWriteBlocked = (path: string): boolean => matchProtected(path) !== null;

	// Guard read/write/edit on protected paths. Reads honor per-pattern
	// blockRead; writes/edits always block on any protected path.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "read" && event.toolName !== "write" && event.toolName !== "edit") {
			return undefined;
		}

		const path = event.input.path as string;
		const blocked =
			event.toolName === "read" ? isReadBlocked(path) : isWriteBlocked(path);
		if (!blocked) return undefined;

		if (ctx.hasUI) {
			ctx.ui.notify(`Blocked ${event.toolName} on protected path: ${path}`, "warning");
		}
		return { block: true, reason: `Path "${path}" is protected` };
	});

	// Best-effort guard for bash commands that read protected files.
	// We extract file-like tokens from the command and check them.
	pi.on("tool_call", async (event, ctx) => {
		if (event.toolName !== "bash") return undefined;

		const command = (event.input.command as string) ?? "";
		if (!command) return undefined;

		// Commands that typically read file contents.
		const readingCommands = /^(?:sudo\s+)?(cat|less|more|head|tail|tac|nl|grep|egrep|fgrep|rg|ag|awk|sed|sort|uniq|cut|tr|strings|file|xxd|hexdump|od|cp|mv|diff|wc)\b/;
		if (!readingCommands.test(command.trim())) return undefined;

		// Extract candidate file paths from the command. Tokens starting with
		// '-' are flags; everything else is a potential path.
		const tokens = command
			.replace(/[|;&]\s*/g, " ")
			.replace(/[<>()"`']/g, " ")
			.split(/\s+/)
			.filter((t) => t && !t.startsWith("-") && !readingCommands.test(t));

		const hit = tokens.find((t) => isReadBlocked(t));
		if (!hit) return undefined;

		if (ctx.hasUI) {
			ctx.ui.notify(`Blocked bash access to protected path: ${hit}`, "warning");
		}
		return { block: true, reason: `Path "${hit}" is protected` };
	});
}
