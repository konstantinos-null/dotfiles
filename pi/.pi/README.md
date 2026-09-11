# pi config

Version-controlled pi configuration. Mirrors `~/.pi/agent/`.

## Setup on a new machine

1. Copy the template to the real location and fill in your values:

   ```sh
   cp ~/.pi/agent/mcp-servers.json.template ~/.pi/agent/mcp-servers.json
   $EDITOR ~/.pi/agent/mcp-servers.json
   ```

2. Edit the `url` in `~/.pi/agent/mcp-servers.json`:
   - `host:port` of your Joplin MCP endpoint (Joplin → Tools → Options →
     Web Clipper → MCP settings)
   - `?token=...` — the auth token Joplin shows for that endpoint.
     **This is per-machine/per-instance; change it.**

3. The real `~/.pi/agent/mcp-servers.json` is git-ignored (see
   `.gitignore` in the repo root) and must never be committed.

## Notes

- `mcp-servers.json` is read by the `mcp-bridge.ts` extension, not pi
  core. Only `"transport": "streamable-http"` entries are loaded; other
  transports are ignored.
- The template is valid JSON (no comments) so you can copy it verbatim
  and just edit the `url` value.
