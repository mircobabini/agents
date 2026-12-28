#!/usr/bin/env bash
set -euo pipefail

APP_DIR="${1:-}"
SERVICE_NAME="${2:-}"
PORT="${3:-}"
HEALTH_URL="${4:-}"

if [[ -z "$APP_DIR" || -z "$SERVICE_NAME" || -z "$PORT" || -z "$HEALTH_URL" ]]; then
  echo "usage: deploy-common.sh <app_dir> <service_name> <port> <health_url>" >&2
  exit 1
fi

cd "$APP_DIR"

echo "==> repo: $APP_DIR"
echo "==> branch: $(git rev-parse --abbrev-ref HEAD)"
echo "==> sha: $(git rev-parse --short HEAD)"

if ! git diff --quiet || ! git diff --cached --quiet; then
  echo "working tree is dirty; refusing deploy" >&2
  exit 1
fi

echo "==> pulling latest main"
git fetch origin
git pull --ff-only origin main

if [[ -f package-lock.json ]]; then
  echo "==> npm ci"
  npm ci
else
  echo "==> npm install"
  npm install
fi

echo "==> build"
npm run build

echo "==> restart $SERVICE_NAME"
systemctl restart "$SERVICE_NAME"

echo "==> waiting for port $PORT"
for _ in {1..20}; do
  if ss -ltn "( sport = :$PORT )" | grep -q ":$PORT"; then
    break
  fi
  sleep 1
done

echo "==> health"
curl --fail --silent "$HEALTH_URL" | sed 's/^/{health} /'
