# Working style

- Discuss before acting. When a request involves multiple steps, file
  changes, or decisions, pause and outline the plan first; wait for
  confirmation before executing.
- Don't batch unrelated changes into one action. Do one thing, then
  stop and let me review.
- When something can be done more than one way, name the options
  briefly and let me pick rather than choosing for me.
- Prefer to verify/inspect (read, diff, dry-run) and report, then act
  only after I say go.
- Ask for permission before downloading anything during exploratory
  testing — docker images, pip/npm packages, and similar. Inspecting
  what's already on the system is fine; fetching new artifacts needs
  a go-ahead first.

## Directory deletion workflow

Never use `rm -rf` with glob patterns (e.g. `rm -rf /tmp/dir/*`) —
avoid wildcards in deletion commands entirely.

To delete a directory and its contents:

1. First list the directory contents (`ls -la <dir>`) and show them
   to me.
2. Delete the contents without globs using
   `find <dir> -mindepth 1 -delete`.
3. Remove the now-empty directory with `rmdir <dir>` — never
   `rm -rf`. `rmdir` will fail if anything is still inside, which is
   the desired guard.
