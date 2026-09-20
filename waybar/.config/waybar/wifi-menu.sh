#!/bin/sh
# WiFi dropdown for the waybar network module (on-click).
# Lists scanned networks (strongest first, deduped); connects on
# selection. Saved/open networks connect directly; unknown secured
# networks prompt for a password. Right-click the module for the
# full nm-connection-editor GUI.

ROFI="rofi -dmenu -i -theme Paper"
# drop down from the top bar, hugging the right edge
POS='window { location: north east; anchor: north east; x-offset: -12px; y-offset: 38px; width: 400px; height: 150px; }'

tmp=$(mktemp)
trap 'rm -f "$tmp"' EXIT
nmcli -t -f ACTIVE,SSID,SIGNAL,SECURITY device wifi list --rescan no >"$tmp" 2>/dev/null

display=$(awk -F: '$2 != "" && !seen[$2]++ {
    mark = ($1 == "yes") ? "* " : "  "
    sec  = ($4 == "") ? "" : "  [" $4 "]"
    printf "%s%s%s  (%s%%)\n", mark, $2, sec, $3
}' "$tmp")
ssids=$(awk -F: '$2 != "" && !seen[$2]++ { print $2 }' "$tmp")

[ -n "$display" ] || exit 0

sel=$(printf '%s\n' "$display" | $ROFI -p WiFi -format i -theme-str "$POS")
case "$sel" in ""|-1) exit 0 ;; esac

ssid=$(printf '%s\n' "$ssids" | sed -n "$((sel + 1))p")
[ -n "$ssid" ] || exit 0

if ! nmcli device wifi connect "$ssid" >/dev/null 2>&1; then
    pw=$($ROFI -password -p "Password: $ssid" -theme-str 'window { location: center; }')
    [ -n "$pw" ] || exit 1
    if ! nmcli device wifi connect "$ssid" password "$pw" >/dev/null 2>&1; then
        command -v notify-send >/dev/null 2>&1 && \
            notify-send -u critical "WiFi" "Failed to connect to $ssid"
        exit 1
    fi
fi
