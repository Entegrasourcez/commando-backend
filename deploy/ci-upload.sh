#!/usr/bin/env bash
# Used by the release workflows. Uploads the tracked source to the server over SSH (reached
# through Tailscale) and runs that environment's deploy script there.
#
#   deploy/ci-upload.sh <prod|staging>
#
# Needs VPS_HOST, VPS_USER, VPS_SSH_KEY, VPS_KNOWN_HOSTS (and optionally VPS_PORT) in the
# environment, plus GITHUB_SHA. Run from the repository root.
set -euo pipefail

ENVIRONMENT="${1:?usage: ci-upload.sh <prod|staging>}"
case "$ENVIRONMENT" in
  prod)    BASE="commando-backend/releases";         SCRIPT="deploy/docker/deploy.sh" ;;
  staging) BASE="commando-backend-staging/releases"; SCRIPT="deploy/staging/deploy.sh" ;;
  *) echo "unknown environment: $ENVIRONMENT" >&2; exit 2 ;;
esac
: "${VPS_HOST:?}" "${VPS_USER:?}" "${VPS_SSH_KEY:?}" "${VPS_KNOWN_HOSTS:?}" "${GITHUB_SHA:?}"
PORT="${VPS_PORT:-22}"

key="$(mktemp)"; known="$(mktemp)"; tarball="$(mktemp --suffix=.tgz)"
trap 'rm -f "$key" "$known" "$tarball"' EXIT
printf '%s\n' "$VPS_SSH_KEY" > "$key"; chmod 600 "$key"
printf '%s\n' "$VPS_KNOWN_HOSTS" > "$known"
COMMON=(-i "$key" -o UserKnownHostsFile="$known" -o StrictHostKeyChecking=yes -o BatchMode=yes)
TARGET="$VPS_USER@$VPS_HOST"

# Tracked files only: no node_modules, build output, uploads or local .env can leak into the upload.
git ls-files -z | tar --null -T - -czf "$tarball"
scp -q "${COMMON[@]}" -P "$PORT" "$tarball" "$TARGET:/tmp/commando-backend-$GITHUB_SHA.tgz"

ssh "${COMMON[@]}" -p "$PORT" "$TARGET" bash -s -- "$GITHUB_SHA" "$BASE" "$SCRIPT" <<'REMOTE'
set -euo pipefail
sha="$1"; rel="$HOME/$2/$sha"
rm -rf "$rel"; mkdir -p "$rel"
tar -xzf "/tmp/commando-backend-$sha.tgz" -C "$rel"
rm -f "/tmp/commando-backend-$sha.tgz"
exec bash "$rel/$3" "$sha"
REMOTE
