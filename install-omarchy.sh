#!/bin/sh
# Installs the Omarchy (Linux) Herdr setup into the live config folder. One way only: repo -> live.
#   ./install-omarchy.sh               copy the files, then reload the herdr terminal app's config
#   ./install-omarchy.sh --files-only  copy the files only
# It installs omarchy/herdr/config.toml and herdr/scripts/ for the terminal app, which Omarchy
# ships. There is no Herdr desktop app on Linux, so no herdr-app/ files. The Claude hook is
# Herdr's own (herdr integration install claude), so claude/ is not installed either.
# It never deletes a live file, and it saves each file it replaces under
# ~/.local/state/herdr-config/backup-<time>/. For the Mac, run install-macos.sh.
set -eu
REPO=$(cd "$(dirname "$0")" && pwd)
{ [ "$(uname -s)" = Linux ] && [ -d "${OMARCHY_PATH:-/usr/share/omarchy}" ] && ! grep -qi microsoft /proc/version 2>/dev/null; } \
  || { echo "install-omarchy.sh is for Omarchy. On a Mac, run ./install-macos.sh; in WSL, ./install-windows.sh." >&2; exit 1; }
# shellcheck source=install-common.sh
. "$REPO/install-common.sh"

put "$REPO/omarchy/herdr" "$HOME/.config/herdr" config.toml
put "$REPO/herdr" "$HOME/.config/herdr" scripts
report_files

command -v socat >/dev/null || echo "balance-panes.sh (ctrl+r) needs socat or nc: omarchy pkg add socat" >&2
# The terminal app reads config.toml again; this fails harmlessly when its server is not running.
if command -v herdr >/dev/null && herdr server reload-config >/dev/null 2>&1; then echo "Reloaded the herdr terminal app's config."; fi
