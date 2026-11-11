---
name: herdr-worktrees
description: "Create, work in, and clean up Herdr worktree-backed workspaces (herdr worktree create/open/remove). Use when the user asks to test or adopt Git worktree workflows with Herdr, or when cleaning up a Herdr worktree workspace. Not the default way of working — only when explicitly requested."
---

# Herdr worktree workspaces

Herdr can create Git worktree-backed workspaces: a linked worktree on a new
branch, opened as its own Herdr workspace with a root pane. Use this workflow
only when explicitly requested; it is not the default way of working.

## Where worktrees live

Herdr keeps its worktrees centralized under its own directory, not next to
the repo:

```
~/.herdr/worktrees/<repo-name>/<branch>/
```

A `--path` option on `herdr worktree create` overrides this.

## Create and work

From a pane inside the repo (must be inside a Git work tree, and
`HERDR_ENV=1`):

```bash
herdr worktree create --branch <branch> --base main --label <label> --no-focus
```

The response contains the new workspace ID (e.g. `wA`), its root pane, and
the checkout path. Parse IDs from the JSON response; do not guess.

Agents started in the root pane inherit the worktree as their cwd, so they
work on the isolated branch without touching the main checkout:

```bash
herdr agent start <name> --kind pi --pane <root-pane-id>
herdr agent prompt <name> "<task>" --wait --timeout 120000
```

## Cleanup — ordering matters

`herdr worktree remove --workspace <id>` removes the checkout **and closes
the workspace** in one step. Do this first; it is the clean exit path:

```bash
herdr worktree remove --workspace <id>
git branch -d <branch>    # safe when the branch has no unique commits
```

If the workspace was already closed, `worktree remove` fails with
`workspace_not_found` — the checkout is then orphaned (still on disk and
registered with git). Recover by reopening, then removing:

```bash
herdr worktree open --path <checkout-path> --no-focus
herdr worktree remove --workspace <new-workspace-id>
```

Verify afterwards:

```bash
git worktree list          # should show only the main checkout
git branch --list
```
