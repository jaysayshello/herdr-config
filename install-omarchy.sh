#!/bin/sh
# Installs the Omarchy (Linux) Herdr setup into the live config folders. One way only: repo -> live.
#   ./install-omarchy.sh               copy the files, then set up the parts that need it
#   ./install-omarchy.sh --files-only  copy the files only: no link handler, ~/.bashrc line or reloads
# The desktop app gets the Mac setup one to one (herdr-app/: layout, mods, scripts, settings,
# theme), with Linux keys (omarchy/herdr-app/keys.json) and without Beads, plus the Windows AI usage
# panel (t3-usage) with its Linux collector (omarchy/herdr-app/mods/t3-usage/). Also: the terminal app
# (omarchy/herdr/config.toml, herdr/scripts/), omp's per-terminal session resume for bash
# (windows/wsl/omp-resume.bash), omp/, orchestrator/ and claude/. Omarchy's pacman updates omp
# and Herdr's terminal app, and the desktop app updates itself, so there is no update job.
# It never deletes a live file, and it saves each file it replaces under
# ~/.local/state/herdr-config/backup-<time>/. For the Mac, run install-macos.sh.
set -eu
REPO=$(cd "$(dirname "$0")" && pwd)
{ [ "$(uname -s)" = Linux ] && [ -d "${OMARCHY_PATH:-/usr/share/omarchy}" ] && ! grep -qi microsoft /proc/version 2>/dev/null; } \
  || { echo "install-omarchy.sh is for Omarchy. On a Mac, run ./install-macos.sh; in WSL, ./install-windows.sh." >&2; exit 1; }
# shellcheck source=install-common.sh
. "$REPO/install-common.sh"

APP=${HERDR_APP_HOME:-$HOME/.config/herdr-app}

# The terminal app.
put "$REPO/omarchy/herdr" "$HOME/.config/herdr" config.toml
put "$REPO/herdr" "$HOME/.config/herdr" scripts

# The desktop app: the Mac's files, minus Beads and the macOS-only scripts (the AppleScript focus
# applet and peon-ping's overlay; herdr-alert.sh and herdr-focus.sh have Omarchy branches).
put "$REPO/omarchy/herdr-app" "$APP" keys.json
put "$REPO/herdr-app" "$APP" settings.json layouts/herdr-t3.svg themes/ghostty.json \
  scripts/balance-panes.sh scripts/herdr-alert.sh scripts/herdr-focus.sh scripts/toast-external.js
for m in "$REPO"/herdr-app/mods/*/; do
  m=$(basename "$m")
  [ "$m" = t3-beads ] || put "$REPO/herdr-app" "$APP" "mods/$m"
done
# The AI usage panel: the Windows panel, with the Node collector in place of the PowerShell one.
put "$REPO/windows/herdr-app" "$APP" mods/t3-usage/main.js mods/t3-usage/mod.json mods/t3-usage/refresh.svg
put "$REPO/omarchy/herdr-app" "$APP" mods/t3-usage
command -v node >/dev/null || echo "The AI usage panel needs Node: omarchy pkg add nodejs" >&2
# The Mac layout without Beads, with the Windows layout's usage block above the sidebar footer.
usage=$(jq -c '.. | objects | select(.id == "usage")' "$REPO/windows/herdr-app/layouts/herdr-t3.json")
layout=$(mktemp)
jq --argjson usage "$usage" 'walk(if type == "object" and has("children") then .children |= (map(select(.id != "beads"))
    | map(if .id == "sidebar-footer" then ($usage, .) else . end)) else . end)' \
  "$REPO/herdr-app/layouts/herdr-t3.json" > "$layout"
write "$APP/layouts/herdr-t3.json" "$layout"
rm -f "$layout"

# omp: per-terminal session resume (the bash side; ~/.bashrc sources it).
put "$REPO/windows/wsl" "$HOME/.config/herdr-omarchy" omp-resume.bash
put_shared
report_files

SOURCE='[ -f ~/.config/herdr-omarchy/omp-resume.bash ] && . ~/.config/herdr-omarchy/omp-resume.bash'
if ! grep -qxF "$SOURCE" "$HOME/.bashrc" 2>/dev/null; then
  [ ! -f "$HOME/.bashrc" ] || { mkdir -p "$BACKUP$HOME"; cp -p "$HOME/.bashrc" "$BACKUP$HOME/.bashrc"; }
  printf '\n# Herdr: per-terminal omp session resume (herdr-config windows/wsl/omp-resume.bash)\n%s\n' "$SOURCE" >> "$HOME/.bashrc"
  echo "updated ~/.bashrc"
fi

# herdr-focus:// links (the orchestrator's More rows) open with scripts/herdr-focus.sh.
apps=${XDG_DATA_HOME:-$HOME/.local/share}/applications
desktop=$(mktemp)
sed "s|@APP@|$APP|" "$REPO/omarchy/herdr-app/herdr-focus.desktop" > "$desktop"
write "$apps/herdr-focus.desktop" "$desktop"
rm -f "$desktop"
xdg-mime default herdr-focus.desktop x-scheme-handler/herdr-focus
update-desktop-database "$apps" 2>/dev/null || true
echo "Set up the herdr-focus:// link handler."

command -v socat >/dev/null || echo "balance-panes.sh (ctrl+r in the terminal app) needs socat or nc: omarchy pkg add socat" >&2
# The terminal app reads config.toml again; this fails harmlessly when its server is not running.
if command -v herdr >/dev/null && herdr server reload-config >/dev/null 2>&1; then echo "Reloaded the herdr terminal app's config."; fi
check_herdr_app
