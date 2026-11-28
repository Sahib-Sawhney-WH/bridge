#!/usr/bin/env bash
# Starts the release build once on macOS or Linux and checks it stays up and opens its data folder.
# Uses a fresh temp BRIDGE_HOME, so no update address is set and Bridge makes no network calls of its own.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
SECONDS_WAIT="${2:-30}"

if [ "${1:-}" != "" ]; then
  BIN="$1"
elif [ "$(uname -s)" = "Darwin" ] && [ -x "$ROOT/src-tauri/target/release/bundle/macos/Bridge.app/Contents/MacOS/bridge" ]; then
  BIN="$ROOT/src-tauri/target/release/bundle/macos/Bridge.app/Contents/MacOS/bridge"
else
  BIN="$ROOT/src-tauri/target/release/bridge"
fi

if [ ! -x "$BIN" ]; then
  echo "No release build at $BIN. Run pnpm release first." >&2
  exit 1
fi

DATA="$(mktemp -d "${TMPDIR:-/tmp}/bridge-smoke.XXXXXX")"
PID=""
cleanup() {
  if [ -n "$PID" ] && kill -0 "$PID" 2>/dev/null; then
    kill "$PID" 2>/dev/null || true
    for _ in $(seq 1 50); do
      kill -0 "$PID" 2>/dev/null || break
      sleep 0.1
    done
    if kill -0 "$PID" 2>/dev/null; then
      kill -9 "$PID" 2>/dev/null || true
    fi
    wait "$PID" 2>/dev/null || true
  fi
  rm -rf "$DATA"
}
trap cleanup EXIT

BRIDGE_HOME="$DATA" "$BIN" &
PID=$!

deadline=$(( $(date +%s) + SECONDS_WAIT ))
while [ ! -f "$DATA/history.db" ]; do
  if ! kill -0 "$PID" 2>/dev/null; then
    wait "$PID" || status=$?
    echo "The release build exited early (exit code ${status:-0})." >&2
    exit 1
  fi
  if [ "$(date +%s)" -ge "$deadline" ]; then
    echo "The release build didn't create history.db within ${SECONDS_WAIT}s. Contents of $DATA:" >&2
    ls -la "$DATA" >&2 || true
    exit 1
  fi
  sleep 0.5
done

sleep 2
if ! kill -0 "$PID" 2>/dev/null; then
  wait "$PID" || status=$?
  echo "The release build exited after startup (exit code ${status:-0})." >&2
  exit 1
fi

echo "Release build started and created history.db."
