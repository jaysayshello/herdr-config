#!/bin/sh
# Shows one Herdr notification outside the app. macOS: peon-ping's notify.sh draws it with the Herdr
# overlay (mac-overlay-herdr.js), in the strip above the Herdr window. Omarchy: a desktop notification.
# The toast mod runs this.
# Usage: herdr-alert.sh <title> <body> <level> <icon_path> <action_json> <theme_json>
#   level: info | success | warning | error (notify()'s levels)
#   action_json: {"name": "...", "args": {...}} or "" ; a click runs it in Herdr
PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/bin:/bin:$PATH"
title=$1 body=$2 level=$3 icon=$4 action=$5 theme=$6
here="$(cd "$(dirname "$0")" && pwd)"

# Omarchy (Linux): the alert is a desktop notification (notify-send, drawn by the Omarchy shell).
# A click brings Herdr forward and runs the action. The wait for the click runs in the background,
# so the toast mod gets exit 0 at once and closes the in-app toast, as on macOS.
if [ "$(uname -s)" = Linux ]; then
  command -v notify-send >/dev/null || { echo "notify-send not found" >&2; exit 1; }
  urgency=normal
  [ "$level" != error ] || urgency=critical
  (
    choice=$(notify-send --app-name=Herdr --urgency="$urgency" ${icon:+--icon="$icon"} \
      --action=default=Open -- "$title" "$body" 2>/dev/null)
    [ "$choice" = default ] || exit 0
    hyprctl dispatch 'hl.dsp.focus({ window = "class:^herdr-app$" })' >/dev/null 2>&1
    name=$(printf '%s' "$action" | jq -r '.name // empty' 2>/dev/null)
    [ -z "$name" ] || herdr-app do "$name" "$(printf '%s' "$action" | jq -c '.args // {}')"
  ) >/dev/null 2>&1 </dev/null &
  exit 0
fi

notify=""
for p in "$HOME/.claude/hooks/peon-ping/scripts/notify.sh" "$(brew --prefix 2>/dev/null)/opt/peon-ping/libexec/scripts/notify.sh"; do
  [ -f "$p" ] && { notify=$p; break; }
done
[ -n "$notify" ] || { echo "peon-ping notify.sh not found" >&2; exit 1; }

case "$level" in
  success) type=complete color=blue ;;
  warning) type=permission color=red ;;
  error) type=error color=red ;;
  *) type=info color=blue ;;
esac

# A click brings Herdr forward, then runs the toast's action (for example agent.focus).
click="open -b dev.herdr.app"
if [ -n "$action" ]; then
  name=$(printf '%s' "$action" | jq -r '.name // empty')
  args=$(printf '%s' "$action" | jq -c '.args // {}')
  [ -n "$name" ] && click="$click; herdr-app do $(printf '%q' "$name") $(printf '%q' "$args")"
fi

# alert-size: "compact" or "large", written by dotfiles/scripts/widgets.sh (laptop / desktop).
size=$(cat "$here/../alert-size" 2>/dev/null || echo large)

# The overlay stays alive in the background for its dismiss time; with the output detached, the
# caller (the toast mod's exec) gets the exit code at once and closes the in-app toast.
exec env PEON_DIR="$here/../peon" PEON_NOTIF_STYLE=overlay PEON_NOTIF_POSITION=herdr \
  PEON_NOTIFY_TYPE="$type" PEON_NOTIF_DISMISS="${HERDR_ALERT_DISMISS:-11}" PEON_NOTIF_ALL_SCREENS=false \
  PEON_CLICK_COMMAND="$click" HERDR_ALERT_TITLE="$title" HERDR_ALERT_THEME="$theme" \
  HERDR_WINDOW="$(jq -r '.bounds | map(tostring) | join(",")' "$here/../window.json" 2>/dev/null)" \
  HERDR_ALERT_SIZE="$size" \
  PEON_MSG_SUBTITLE="" bash "$notify" "$body" "$title" "$color" "$icon" >/dev/null 2>&1 </dev/null
