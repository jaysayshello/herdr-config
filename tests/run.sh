#!/bin/sh
# Runs the tests (bun test) in a sandbox, the same way bench/run.sh runs the suite.
#   tests/run.sh [--fast | --live] [bun test args]
# --fast: only tests/*.test.ts, a few seconds. They run the code in this process with fakes.
# --live: only tests/live/. They open a test Herdr window or core, or run slow real programs (bd,
# a full install). With no flag, both tiers run. A file argument (tests/keys.test.ts) runs only
# the files you give.
# HOME, the herdr-core session and the Herdr app home all point into /tmp/hb-<pid> (short: macOS caps
# socket paths at 103 bytes) before Bun starts (Bun reads HOME once), so no test can reach the real
# window, core or state (bench/lib/guard.ts checks it). The core session is herdrtest, not the bench's
# herdrbench, so a test run and a bench run never share a core.
set -eu
here=$(cd "$(dirname "$0")" && pwd)
BUN=$(command -v bun || echo "$HOME/.bun/bin/bun")
[ -x "$BUN" ] || { echo "tests: bun not found" >&2; exit 1; }
tier=all
case "${1:-}" in
  --fast) tier=fast; shift ;;
  --live) tier=live; shift ;;
esac
ROOT=/tmp/hb-$$
mkdir -p "$ROOT/h"
export BENCH_ROOT="$ROOT" BENCH_REAL_PATH="$PATH" BENCH_REAL_HOME="$HOME"
export HOME="$ROOT/h" HC_SESSION=herdrtest HERDR_APP_HOME="$ROOT/h/.config/herdr-app" HERDR_APP_NO_SOUND=1
export PATH="$HOME/.local/bin:$PATH"
# The terminal this runs in belongs to the real core: its id must not reach the code under test.
# The tests set their own Claude config folder.
unset HC_TERMINAL_ID HC_TERMINAL_SOCKET HC_SCOPE CLAUDE_CONFIG_DIR
cd "$here/.."
picked=
for a in "$@"; do case $a in -*) ;; */* | *.ts) picked=1 ;; esac; done
if [ -z "$picked" ]; then
  case $tier in
    fast) set -- ./tests/*.test.ts "$@" ;;
    live) set -- ./tests/live/ "$@" ;;
    all) set -- tests/ "$@" ;;
  esac
fi
status=0
if [ "$tier" = fast ]; then
  "$BUN" test "$@" || status=$?
else
  # caffeinate keeps the Mac and its display awake: Herdr does not draw while the display sleeps.
  # Linux (Omarchy) has no caffeinate.
  if [ -x /usr/bin/caffeinate ]; then /usr/bin/caffeinate -di "$BUN" test "$@" || status=$?
  else "$BUN" test "$@" || status=$?; fi
fi
[ -n "${TESTS_KEEP:-}" ] && echo "tests: sandbox kept in $ROOT" || rm -rf "$ROOT"
exit "$status"
