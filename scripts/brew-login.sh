#!/usr/bin/env bash
#
# Generate an Stranger Agents session for local CLI use (no email needed).
# Consumes the verify endpoint to get a real JWT, then saves it
# in a format that works with curl on localhost (no Secure flag).
#
# Usage: ./scripts/brew-login.sh <email>
#
# Configuration (override via env vars):
#   STRANGER_AGENTS_DB        Path to the Stranger Agents SQLite DB. Required.
#   STRANGER_AGENTS_BASE_URL  Local dev server URL. Default: http://localhost:3017
#
# Security: Only works with local DB access on the host running the app.
# The magic link token expires in 10 minutes; the session lasts 30 days.

set -euo pipefail

# Load env vars (same source as the app)
# shellcheck disable=SC1090
source ~/.env 2>/dev/null || true

DB="${STRANGER_AGENTS_DB:-}"
BASE_URL="${STRANGER_AGENTS_BASE_URL:-http://localhost:3017}"
EMAIL="${1:-}"

if [[ -z "$DB" ]]; then
  echo "Error: set STRANGER_AGENTS_DB to the Stranger Agents SQLite DB path (e.g. \$DATA_DIR/agents.db)" >&2
  exit 1
fi

if [[ -z "$EMAIL" ]]; then
  echo "Usage: $(basename "$0") <email>" >&2
  exit 1
fi

# Verify user exists
USER=$(sqlite3 "$DB" "SELECT name FROM users WHERE email = '$EMAIL'" 2>/dev/null || true)
if [[ -z "$USER" ]]; then
  echo "Error: No user with email '$EMAIL' in the database" >&2
  exit 1
fi

# Generate magic link token (64 hex chars, same as auth.ts)
TOKEN=$(openssl rand -hex 32)
EXPIRES=$(date -u -d '+10 minutes' '+%Y-%m-%dT%H:%M:%S.000Z')
sqlite3 "$DB" "INSERT INTO auth_tokens (token, email, expires_at) VALUES ('$TOKEN', '$EMAIL', '$EXPIRES')"

# Hit the verify endpoint to get a real signed JWT (same path as browser login)
JWT=$(curl -s "${BASE_URL}/api/auth/verify?token=${TOKEN}" -D - -o /dev/null 2>/dev/null \
  | grep -i 'set-cookie: fg-session=' \
  | sed 's/.*fg-session=//;s/;.*//' \
  | tr -d '\r')

if [[ -z "$JWT" ]]; then
  echo "Error: Failed to get session token from verify endpoint" >&2
  echo "Is the Stranger Agents dev server running on port 3017?" >&2
  exit 1
fi

# Save JWT to a file for easy reuse
JWT_FILE="/tmp/agents-jwt.txt"
echo -n "$JWT" > "$JWT_FILE"

# Also write a curl-compatible cookie jar (without Secure flag so curl sends it over HTTP)
COOKIE_FILE="/tmp/agents-cookies.txt"
cat > "$COOKIE_FILE" <<COOKIEOF
# Netscape HTTP Cookie File
#HttpOnly_localhost	FALSE	/	FALSE	0	fg-session	${JWT}
COOKIEOF

echo "Logged in as $USER ($EMAIL)"
echo ""
echo "JWT saved to $JWT_FILE"
echo "Cookie jar saved to $COOKIE_FILE"
echo ""
echo "Usage:"
echo "  curl -b $COOKIE_FILE http://localhost:3017/api/auth/me"
echo "  curl -H 'Cookie: fg-session='\$(cat $JWT_FILE) http://localhost:3017/api/auth/me"
