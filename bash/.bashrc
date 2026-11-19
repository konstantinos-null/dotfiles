# ~/.bashrc: executed by bash(1) for non-login shells.
# see /usr/share/doc/bash/examples/startup-files (in the package bash-doc)
# for examples

# If not running interactively, don't do anything
case $- in
    *i*) ;;
      *) return;;
esac

# don't put duplicate lines or lines starting with space in the history.
# See bash(1) for more options
HISTCONTROL=ignoreboth:ignoredups:erasedups

# append to the history file, don't overwrite it
shopt -s histappend

# for setting history length see HISTSIZE and HISTFILESIZE in bash(1)
HISTSIZE=9000
HISTFILESIZE=9999

# check the window size after each command and, if necessary,
# update the values of LINES and COLUMNS.
shopt -s checkwinsize

# make less more friendly for non-text input files, see lesspipe(1)
[ -x /usr/bin/lesspipe ] && eval "$(SHELL=/bin/sh lesspipe)"

# set variable identifying the chroot you work in (used in the prompt below)
if [ -z "${debian_chroot:-}" ] && [ -r /etc/debian_chroot ]; then
    debian_chroot=$(cat /etc/debian_chroot)
fi

# set a fancy prompt (non-color, unless we know we "want" color)
case "$TERM" in
    xterm-color|*-256color) color_prompt=yes;;
esac

# ANSI color palette (used by the fallback PS1 below)
COLOR_RED="\033[0;31m"
COLOR_YELLOW="\033[0;33m"
COLOR_GREEN="\033[0;32m"
COLOR_OCHRE="\033[38;5;95m"
COLOR_BLUE="\033[0;34m"
COLOR_WHITE="\033[38;5;15m"
COLOR_PURPLE="\033[38;5;163m"
COLOR_RESET="\033[0m"

# If this is an xterm set the title to user@host:dir
case "$TERM" in
xterm*|rxvt*)
    PS1="\[\e]0;${debian_chroot:+($debian_chroot)}\u@\h: \w\a\]$PS1"
    ;;
*)
    ;;
esac

# Alias definitions.
if [ -f ~/.bash_aliases ]; then
    . ~/.bash_aliases
fi

# enable programmable completion features (you don't need to enable
# this, if it's already enabled in /etc/bash.bashrc and /etc/profile
# sources /etc/bash.bashrc).
if ! shopt -oq posix; then
  if [ -f /usr/share/bash-completion/bash_completion ]; then
    . /usr/share/bash-completion/bash_completion
  elif [ -f /etc/bash_completion ]; then
    . /etc/bash_completion
  fi
fi


# fzf: resolve distro-specific binary names (bat/batcat, fd/fdfind).
# type -P (not command -v): PATH search only, ignores the fd/bat aliases from .bash_aliases
BAT="$(type -P bat || type -P batcat)"
FD="$(type -P fd || type -P fdfind)"
[ -n "$BAT" ] && export FZF_DEFAULT_OPTS="--preview '$BAT --color=always {}'"
[ -n "$FD" ] && export FZF_CTRL_T_COMMAND="$FD . --hidden --exclude .git"
unset BAT FD

# Editor: helix default, nvim fallback, vi last resort
if type -P hx >/dev/null 2>&1; then
    EDITOR_BIN=hx
elif type -P nvim >/dev/null 2>&1; then
    EDITOR_BIN=nvim
else
    EDITOR_BIN=vi
fi
export EDITOR="$EDITOR_BIN"
export SUDO_EDITOR="$EDITOR_BIN"
unset EDITOR_BIN

PROMPT_COMMAND="history -a; history -c; history -r; $PROMPT_COMMAND"


#:Tmux stuff {{{
if command -v tmux >/dev/null 2>&1; then
    # only auto-attach from a real interactive terminal that is wide enough,
    # so small clients (ssh from phone, nested shells) don't resize the session
    if [ -z "${TMUX}" ] && [ -n "${PS1}" ] && [ "$(tput cols 2>/dev/null || echo 0)" -ge 100 ] \
       && [ "$(ps -o comm= -p $PPID 2>/dev/null)" != "herdr" ]; then
        tmux attach >/dev/null 2>&1 || tmux new -A -s main
    fi
fi
# }}}

bind 'TAB:menu-complete'
bind "set show-all-if-ambiguous on"
bind "set menu-complete-display-prefix on"

# Prompt: oh-my-posh when available, plain colored fallback otherwise.
# The fallback keeps a usable prompt on servers / bare shells without oh-my-posh.
# __git_prompt_branch shows the current branch (or short SHA when detached) in the
# fallback prompt; oh-my-posh shows it natively in its theme, so this is only needed
# when the fallback PS1 is active.
__git_prompt_branch() {
    local ref
    ref=$(git symbolic-ref --short HEAD 2>/dev/null) \
        && { echo " ($ref)"; return; }
    ref=$(git rev-parse --short HEAD 2>/dev/null) \
        && echo " ($ref)"   # detached HEAD: short SHA
}

if command -v oh-my-posh >/dev/null 2>&1; then
    eval "$(oh-my-posh init --config ~/.config/ohmyposh/.kkn.omp.json bash)"
elif [ "$color_prompt" = yes ]; then
    PS1="\[$COLOR_GREEN\]\u@\h\[$COLOR_WHITE\]:\[$COLOR_PURPLE\]\w\[$COLOR_RESET\]\$(__git_prompt_branch)\$ "
else
    PS1="\u@\h:\w\$(__git_prompt_branch)\$ "
fi
unset color_prompt

eval "$(direnv hook bash)"
source ~/.bashutils.sh

# secrets, per-machine, not committed
[ -f "$HOME/.bash_secrets" ] && . "$HOME/.bash_secrets"

# mise (dev tool version manager)
eval "$($HOME/.local/bin/mise activate bash)"
