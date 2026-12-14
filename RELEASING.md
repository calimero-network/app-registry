# Releasing the registry site

The registry site (the frontend and the `api/` functions, Vercel project `mero-registry`) runs on staging first.
Production runs only a commit that staging has already run.

| Environment | Domain                                | Deployed by                                              | Storage                              |
| ----------- | ------------------------------------- | -------------------------------------------------------- | ------------------------------------ |
| staging     | `apps.staging.cloud.calimero.network` | every merge to `main` (`site-staging.yml`)               | `PREVIEW_REDIS_URL`, `PREVIEW_GCS_*` |
| production  | `apps.calimero.network`               | a reviewed promotion of that commit (`site-promote.yml`) | `REDIS_URL`, `GCS_*`                 |

## What a merge to main does

1. `site-staging.yml` deploys the commit to Vercel's `staging` environment and smoke-checks `/api/healthz`.
2. Production does not change. `vercel.json` turns Vercel's Git deployments off, so no branch deploys on its own.
3. `semantic-release.yml` still runs: it releases `@calimero-network/registry-cli` to npm when the CLI changed, behind
   the `npm-publish` environment. It tags `cli-v*`, which does not start `deploy.yml` (that one listens for `v*`).

## Promote to production

1. Check the commit on staging.
2. Actions, **Site promote**, run from `main` with the full commit SHA.
3. The `check` job refuses a commit that is not on `main` or has no ready staging deployment.
4. A reviewer on `registry-site-production` approves; the author cannot approve their own run.
5. The `promote` job builds that commit with production's variables without assigning the domain, smoke-checks the
   build, then promotes that build to `apps.calimero.network` (no second build) and smoke-checks the domain.

Why production is rebuilt from the commit instead of serving the staging deployment: a staging deployment runs with
`VERCEL_ENV=preview`, so its API reads the `PREVIEW_` storage variables (`shared/storage-env.js`). Serving it on the
production domain would send production's traffic to staging's Redis and bucket. Vercel rebuilds a non-production
deployment on promotion anyway.

## Roll back

`vercel rollback` (or Instant Rollback in the dashboard) to the previous production deployment. That does not rebuild.
Then fix forward on `main`; the fix goes through staging like any other change.

## Storage isolation

Outside production, `shared/storage-env.js` reads only the `PREVIEW_`-prefixed storage variables, and refuses storage
(HTTP 503) when `PREVIEW_REDIS_URL` is missing. Staging's values must point at staging's Redis and bucket; see
[ENV_CONFIG.md](ENV_CONFIG.md).
