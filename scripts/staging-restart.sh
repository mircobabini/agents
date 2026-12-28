#!/usr/bin/env bash
# One-shot restart for a non-production Stranger Agents instance.
#
# Builds whatever's in the working directory (dirty tree OK, no pull) and
# restarts the target systemd service. This is the everyday command for
# "I made a change, I want to see it on a test instance."
#
# Handles the "orphaned next-server holding the port" problem by pkill-ing
# any stragglers before asking systemd to restart — root cause of
# "restart silently served stale code" incidents when next-server trees
# reparent to PID 1 and survive systemctl stop.
#
# If you want to sync with origin/main first, run:
#   git pull --ff-only origin main
# then run this script.
#
# Configuration (override via env vars if your setup differs):
#   STRANGER_AGENTS_SERVICE   systemd service name   (default: stranger-agents)
#   STRANGER_AGENTS_PORT      port served by next    (default: 3018)
#   STRANGER_AGENTS_URL       public URL (for the done message, optional)
#
# Usage:  STRANGER_AGENTS_SERVICE=stranger-agents bash scripts/staging-restart.sh
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
APP_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SERVICE_NAME="${STRANGER_AGENTS_SERVICE:-stranger-agents}"
PORT="${STRANGER_AGENTS_PORT:-3018}"
PUBLIC_URL="${STRANGER_AGENTS_URL:-}"

cd "$APP_DIR"

echo "==> repo:    $APP_DIR"
echo "==> service: $SERVICE_NAME (port $PORT)"
echo "==> branch:  $(git rev-parse --abbrev-ref HEAD)"
echo "==> sha:     $(git rev-parse --short HEAD)"
if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "==> tree:    dirty (local changes — that's fine for dev)"
else
  echo "==> tree:    clean"
fi

echo "==> build"
npm run build

echo "==> stopping $SERVICE_NAME"
sudo systemctl stop "$SERVICE_NAME" || true

# Kill any lingering next-server processes bound to $PORT.
# Orphaned trees parent-reassign to PID 1 and survive systemctl stop —
# they then block the restart with EADDRINUSE.
if ss -ltn "( sport = :$PORT )" | grep -q ":$PORT"; then
  echo "==> killing orphan on :$PORT"
  pids=$(ss -ltnp "( sport = :$PORT )" 2>/dev/null | grep -oP 'pid=\K[0-9]+' | sort -u)
  if [[ -n "$pids" ]]; then
    kill $pids 2>/dev/null || true
    sleep 1
    kill -9 $pids 2>/dev/null || true
  fi
  # Fallback: catch anything matching the next-server commandline for this port
  pkill -f "next.*--port $PORT" 2>/dev/null || true
fi

echo "==> starting $SERVICE_NAME"
sudo systemctl start "$SERVICE_NAME"

echo "==> waiting for :$PORT"
for i in $(seq 1 20); do
  if ss -ltn "( sport = :$PORT )" | grep -q ":$PORT"; then
    echo "    up in ${i}s"
    break
  fi
  sleep 1
done

if ! ss -ltn "( sport = :$PORT )" | grep -q ":$PORT"; then
  echo "==> FAILED: :$PORT never came up" >&2
  sudo systemctl status "$SERVICE_NAME" --no-pager | head -15 >&2
  exit 1
fi

BUILD_ID="$(cat "$APP_DIR/.next/BUILD_ID" 2>/dev/null || echo unknown)"
echo "==> build id: $BUILD_ID"

echo "==> health (local)"
if curl --fail --silent --max-time 3 "http://127.0.0.1:$PORT/api/health" | sed 's/^/    {health} /'; then
  echo
else
  echo "    (health endpoint unreachable or returned non-2xx — check auth)"
fi

echo "==> plugins"
sudo journalctl -u "$SERVICE_NAME" --since "30 seconds ago" --no-pager 2>/dev/null \
  | grep -oE '\[plugins\] Loaded: .*' | tail -1 | sed 's/^/    /'

if [[ -n "$PUBLIC_URL" ]]; then
  echo "==> done. live at $PUBLIC_URL"
else
  echo "==> done. serving on http://127.0.0.1:$PORT"
fi
