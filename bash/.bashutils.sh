#!/bin/bash

# fzf key-bindings + completion (paths differ across distros; guard each)
[ -f /usr/share/doc/fzf/examples/key-bindings.bash ] && \
    source /usr/share/doc/fzf/examples/key-bindings.bash
[ -f /usr/share/doc/fzf/examples/completion.bash ] && \
    source /usr/share/doc/fzf/examples/completion.bash
[ -f ~/.fzf.bash ] && source ~/.fzf.bash

# autojump
[ -f /usr/share/autojump/autojump.bash ] && \
    source /usr/share/autojump/autojump.bash

# per-tool completion scripts (helm, kubectl, hugo, minikube, ...)
for i in ~/.completions/*_comp.sh ~/.completions/.*_comp.sh; do
    [ -r "$i" ] && source "$i"
done
unset i
