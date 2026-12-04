#!/usr/bin/env bash
# Runs ON THE SERVER from inside an uploaded release: ~/commando-backend/releases/<sha>/deploy/docker/deploy.sh
#
#   deploy.sh <sha>
#
# Builds the new image (the running container keeps serving meanwhile), starts it (its entrypoint
# applies Prisma migrations), health-checks it, and puts the previous image back if the check fails.
# Migrations are not rolled back, so keep them backwards compatible.
#
# Layout:
#   ~/commando/shared/backend.env      settings, never in git
#   ~/commando/shared/pg-ca.crt        CA of the managed Postgres
#   ~/commando/shared/tag-backend      image tag of the last healthy deploy
#   ~/commando-backend/releases/<sha>/ uploaded source (build context), newest 5 kept
set -euo pipefail

SHA="${1:?usage: deploy.sh <sha>}"
COMMANDO_HOME="${COMMANDO_HOME:-$HOME/commando}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
export COMMANDO_HOME BACKEND_PORT="${BACKEND_PORT:-4000}"
HEALTH_TIMEOUT="${HEALTH_TIMEOUT:-120}"
TAG="$(printf '%s' "$SHA" | tr -c 'A-Za-z0-9_.-' '-' | cut -c1-40)"
export TAG
compose() { docker compose -f "$HERE/docker-compose.yml" "$@"; }

for f in backend.env pg-ca.crt; do
  [ -f "$COMMANDO_HOME/shared/$f" ] || { echo "Missing $COMMANDO_HOME/shared/$f" >&2; exit 1; }
done
docker network inspect commando >/dev/null 2>&1 || docker network create commando >/dev/null

echo "==> build backend (tag $TAG)"
compose build backend

PREV="$(cat "$COMMANDO_HOME/shared/tag-backend" 2>/dev/null || true)"
rollback() {
  echo "!! health check failed, rolling back" >&2
  compose logs --tail=60 backend >&2 || true
  if [ -n "$PREV" ]; then TAG="$PREV" compose up -d --no-build backend || true; fi
  exit 1
}
compose up -d --no-build backend || rollback

url="http://127.0.0.1:$BACKEND_PORT/health"; ok=0
for _ in $(seq 1 $((HEALTH_TIMEOUT / 3))); do
  if curl -fsS -o /dev/null "$url" 2>/dev/null; then ok=1; break; fi
  sleep 3
done
[ "$ok" = 1 ] || rollback
echo "healthy: backend ($url)"
echo "$TAG" > "$COMMANDO_HOME/shared/tag-backend"

docker images commando-backend --format '{{.Tag}}' | tail -n +6 | while read -r t; do
  case "$t" in "$TAG"|"$PREV") ;; *) docker rmi "commando-backend:$t" >/dev/null 2>&1 || true ;; esac
done
docker builder prune -f --filter until=168h >/dev/null 2>&1 || true
for d in $(ls -1dt "$HOME"/commando-backend/releases/*/ 2>/dev/null | tail -n +6); do rm -rf "$d"; done
echo "Deployed commando backend @ $SHA"
