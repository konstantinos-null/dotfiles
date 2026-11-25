# vibe-acp

Run [Mistral Vibe](https://www.npmjs.com/package/mistral-vibe) (`vibe-acp`) as an
external sub-agent inside pi, via the Agent Client Protocol (ACP v1). The
extension spawns `vibe-acp` as a child process and speaks newline-delimited
JSON-RPC 2.0 over stdio to it.

## Tool: `vibe`

Registered as a single model-facing tool with these actions:

| Action | Params | What it does |
|---|---|---|
| `prompt` | `prompt` (required), `session_id?`, `cwd?`, `new_session?`, `auto_approve?`, `timeout_s?` | Sends a task to vibe. Creates a new vibe session unless `session_id` is given or the previous one is reused. |
| `list` | `cwd?` | Lists vibe's stored sessions for a directory. |
| `load` | `session_id` (required), `cwd?`, `auto_approve?` | Resumes a stored vibe session. |
| `close` | `session_id` (required) | Closes a vibe session. |

Behavior notes:

- **Sessions**: fresh sessions get vibe's default mode (`accept-edits`).
  Without `session_id`, the last session in the same cwd is reused;
  `new_session: true` forces a fresh one. The result reports the session id so
  follow-up calls can continue the same conversation.
- **Permissions**: when vibe requests permission for a tool call, the request
  is routed to pi's UI (`Allow once` / `Allow for this session` / `Always
  allow` / `Deny`). Headless runs (print/json mode) auto-deny and say so in
  the result. `auto_approve: true` switches the vibe session to its
  `auto-approve` mode instead — vibe then runs everything unattended.
- **Streaming**: tool-call progress and agent text are streamed into the TUI
  while the prompt runs; Ctrl+C on the tool aborts via ACP `session/cancel`.
- **Timeout**: prompts default to 300 s (`timeout_s`, max 1800).
- **Usage**: token counts from vibe are reported per turn.

## Configuration

- `VIBE_ACP_COMMAND` env var overrides the binary to spawn (default
  `vibe-acp`).

## Files

- `acp-client.ts` — minimal ACP client (process + JSON-RPC transport,
  permission routing).
- `index.ts` — the `vibe` tool, session management, UI wiring.

Validated against `vibe-acp` 3.1.4 (`agent_client_protocol` 0.11, protocol
version 1). Requires `~/.vibe` auth to be set up (`vibe --setup`).
