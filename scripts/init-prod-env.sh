#!/bin/sh
# Writes .env.prod for docker-compose.prod.yml with fresh random passwords and secrets.
# Usage: scripts/init-prod-env.sh [port]   (default 3100; the app runs on http://localhost:<port>)
set -eu
cd "$(dirname "$0")/.."
if [ -e .env.prod ]; then
  echo ".env.prod already exists; remove it first to start over (the database keeps the old passwords)." >&2
  exit 1
fi
url="http://localhost:${1:-3100}"
umask 077
env=$(sh docker/init-env.sh "$url")
printf '%s\n' "$env" > .env.prod
echo "Wrote .env.prod (app on $url)."
