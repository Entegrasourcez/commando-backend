#!/bin/sh
# Deploy the Commando backend staging stack from the release this script lives in.
#   CI:     .github/workflows/staging.yml runs deploy/ci-upload.sh staging, which runs this.
#   Manual: on staging-1, deploy/staging/deploy.sh <sha>
# Settings: ~/secrets/commando-staging/backend.env (POSTGRES_PASSWORD, DATABASE_URL, JWT_*,
# CORS_ORIGIN, R2_*, STAGING_ADMIN_PASSWORD), never in git. The Compose project name is fixed,
# so the database survives across releases.
set -eu

SHA="${1:-unknown}"
cd "$(dirname "$0")"
STAGING_ENV_FILE="${STAGING_ENV_FILE:-$HOME/secrets/commando-staging/backend.env}"
[ -f "$STAGING_ENV_FILE" ] || { echo "Missing $STAGING_ENV_FILE" >&2; exit 1; }
export STAGING_ENV_FILE
grep -E '^POSTGRES_PASSWORD=' "$STAGING_ENV_FILE" > .env
docker network inspect commando-staging >/dev/null 2>&1 || docker network create commando-staging >/dev/null

echo "Deploying commando backend staging @ $SHA"
nice -n 10 docker compose build backend
nice -n 10 docker compose --profile jobs build seed
docker compose up -d --wait postgres
docker compose up -d --no-build --wait --wait-timeout 300 backend   # entrypoint runs migrations
docker compose --profile jobs run --rm seed >/dev/null
# The seed's demo admin has a well-known dev password: replace it with the staging one.
docker compose exec -T backend node --input-type=module -e '
  const { hashPassword } = await import("/app/dist/lib/password.js");
  const { PrismaClient } = await import("@prisma/client");
  const p = new PrismaClient();
  const hash = await hashPassword(process.env.STAGING_ADMIN_PASSWORD);
  const r = await p.user.updateMany({ where: { email: "admin@commando.local" }, data: { passwordHash: hash } });
  console.log("staging admin password set:", r.count);
  await p.$disconnect();'

docker image prune -f >/dev/null
docker builder prune -f --keep-storage 3gb >/dev/null
for d in $(ls -1dt "$HOME"/commando-backend-staging/releases/*/ 2>/dev/null | tail -n +6); do rm -rf "$d"; done
echo "Commando backend staging deploy OK"
