#!/bin/sh
# Rofi script mode: sway window switcher.
# Lists every window (any workspace); selecting one runs `[con_id=N] focus`,
# which switches to its workspace and focuses it (the built-in rofi `window`
# mode uses wlr-foreign-toplevel activate, which sway does not jump
# workspaces for).
#
# Protocol: called with no args (ROFI_RETV=0) to list; on selection
# (ROFI_RETV=1) ROFI_INFO carries the con_id. Row options: `info` MUST
# precede `icon` — rofi drops info if icon comes first.

if [ "$ROFI_RETV" = "1" ]; then
    swaymsg "[con_id=${ROFI_INFO}] focus" >/dev/null 2>&1
    exit 0
fi

printf '\0no-custom\x1ftrue\n'
swaymsg -t get_tree | jq -r '
    .. | select(.type? == "con")
    | select((.app_id? // .window_properties?.class // "") != "")
    | select((.name // "") != "")
    | "\(.app_id // .window_properties.class) \u2014 \(.name)\u0000info\u001f\(.id)\u0000icon\u001f\(.app_id // .window_properties.class)"'
