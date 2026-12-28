#!/usr/bin/env bash
# seeds.sh — draw N random seed words for the make-toy skill.
#
# Usage:
#   bash seeds.sh        # 7 seeds (default)
#   bash seeds.sh 5      # 5 seeds
#
# Resolves the bundled wordlist relative to this script, so it works from
# any working directory. Prints the seeds space-separated on one line.
set -euo pipefail

N="${1:-7}"
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WORDLIST="$SCRIPT_DIR/wordlist.txt"

if [[ ! -f "$WORDLIST" ]]; then
  echo "wordlist not found at $WORDLIST" >&2
  exit 1
fi

if command -v shuf >/dev/null 2>&1; then
  shuf -n "$N" "$WORDLIST" | tr '\n' ' '
else
  # Portable fallback when shuf is unavailable (e.g. some macOS setups).
  awk 'BEGIN{srand()} {print rand() "\t" $0}' "$WORDLIST" \
    | sort -n | cut -f2- | head -n "$N" | tr '\n' ' '
fi
echo
