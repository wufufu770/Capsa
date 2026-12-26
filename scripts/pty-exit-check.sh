#!/bin/sh
# Pty smoke check: run the real TUI entry (dist/capsa.js) on a pseudo-terminal,
# send double Ctrl+C, and assert the process exits promptly instead of hanging.
set -u
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
TMP="$(mktemp -d)"
HOME_DIR="$TMP/home"
WS="$TMP/ws"
mkdir -p "$HOME_DIR/.config/capsa" "$WS"
EXTRA_ARGS="${1:-}"

fail() { echo "FAIL: $*"; exit 1; }

[ -f "$ROOT/dist/capsa.js" ] || fail "dist/capsa.js missing (run npm run build)"

# `script` gives the child a real pty; feed it two Ctrl+C bytes then EOF.
# A hang is caught by the outer timeout (exit 124).
( sleep 2; printf '\003'; sleep 1; printf '\003'; sleep 2 ) | \
  HOME="$HOME_DIR" CAPSA_HOME="$HOME_DIR/.config/capsa" NO_COLOR=1 \
  timeout 25 script -qec "node $ROOT/dist/capsa.js --workspace $WS $EXTRA_ARGS" /dev/null >"$TMP/out.txt" 2>&1
CODE=$?
if [ "$CODE" -eq 124 ]; then
  echo "----- captured output -----"
  tail -20 "$TMP/out.txt"
  rm -rf "$TMP"
  fail "TUI did not exit after double Ctrl+C (timed out)"
fi
rm -rf "$TMP"
echo "OK: TUI exited after double Ctrl+C (pty${EXTRA_ARGS:+, $EXTRA_ARGS})"
