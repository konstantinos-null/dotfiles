# pi config

Pi configuration, managed with GNU stow. This package IS the live config —
`stow -t ~ pi` symlinks the contents of `.pi/` into `~/.pi/`.

## Setup on a new machine

```sh
cd ~/dotfiles
stow -t ~ pi
```

Then set up MCP servers (per-machine, never committed):

1. `cp ~/.pi/agent/mcp-servers.json.template ~/.pi/agent/mcp-servers.json`
2. Edit the `url` in `~/.pi/agent/mcp-servers.json`:
   - `host:port` of your Joplin MCP endpoint (Joplin → Tools → Options →
     Web Clipper → MCP settings)
   - `?token=...` — the auth token Joplin shows for that endpoint.
     **This is per-machine/per-instance; change it.**
3. The real `~/.pi/agent/mcp-servers.json` is git-ignored (see `.gitignore`
   in the repo root) and must never be committed.

## Notes

- `mcp-servers.json` is read by the `mcp-bridge.ts` extension, not pi
  core. Only `"transport": "streamable-http"` entries are loaded; other
  transports are ignored.
- `scaleway-extension.js` is a copied build artifact kept here as a
  backup; the original source lives in `~/code/pi/extensions/scaleway-extension/`.
- `auth.json`, `models-store.json`, `sessions/` and `keybindings.json` are
  live-only runtime state and are not versioned.
