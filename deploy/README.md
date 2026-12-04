# Releasing the Commando backend

Commando runs on DigitalOcean (Bangalore) as Docker containers, the same way as wfm, quality,
leadflow and lms. It is two repos deployed separately: this one (backend) and Commando-frontend. On each
server they share a Docker network (`commando` in production, `commando-staging` in staging),
where the frontend proxies `/api` to the backend as `http://backend:4000`. Nothing is open to the
internet: the site goes through a Cloudflare Tunnel to the frontend, and GitHub reaches the
servers over Tailscale (SSH only).

| Branch | Workflow | Server | Site |
|---|---|---|---|
| `release/staging` | `.github/workflows/staging.yml` | `staging-1` (Tailscale `do-staging-1`) | https://commando-staging.salesradar.live |
| `release/prod` | `.github/workflows/release-prod.yml` | `prod-1` (Tailscale `do-prod-1`) | https://commando.salesradar.live |

```bash
git push origin main:release/staging   # deploy staging
git push origin main:release/prod      # deploy production
```

Each job runs on a GitHub-hosted runner, joins Tailscale as `tag:ci`, uploads the tracked source
(`deploy/ci-upload.sh <prod|staging>`) and runs the deploy script on the server, which builds the
image with the repo's `Dockerfile`, starts it, health-checks it and (production) rolls back to
the previous image if the check fails.

## Backend layout

Production (`prod-1`):

```
~/commando/shared/backend.env       settings, never in git
~/commando/shared/pg-ca.crt         CA of the managed Postgres (doctl databases get-ca)
~/commando/shared/tag-backend       image tag of the last healthy deploy (rollback)
~/commando-backend/releases/<sha>/  uploaded source, newest 5 kept
```

- Postgres: DigitalOcean managed `pg-prod`, database `commando`. Prisma 6 TLS:
  `?sslmode=require&sslaccept=strict&sslcert=/etc/commando/pg-ca.crt`. The image's entrypoint runs
  `prisma migrate deploy` on every start. Migrations are not rolled back with the image, so keep
  them backwards compatible.
- Files: Cloudflare R2.

Staging (`staging-1`): own Postgres container (no production data), seeded with roles and
reference data; the seed's demo admin `admin@commando.local` gets `STAGING_ADMIN_PASSWORD` from
`~/secrets/commando-staging/backend.env`. It uses the production R2 bucket for now.
