#!/bin/sh
# Pick a directory under $HOME/code with fzf and open a new tmux window there.
# Invoked via:  bind-key C-l popup -E "$HOME/.config/tmux/pick-window.sh"
# fd may be installed as `fd` or `fdfind` (Debian/Ubuntu package); aliases don't
# exist in scripts, so resolve the binary explicitly.
FD="${FD:-$(command -v fd || command -v fdfind)}"
dir=$("$FD" . "$HOME/code" --type d 2>/dev/null | fzf) || exit 0
[ -n "$dir" ] && tmux new-window -c "$dir" -n "$(basename "$dir")"
