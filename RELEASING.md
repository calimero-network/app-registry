# Releasing

Two things are released from here: the registry site itself, and the
packages it serves. This file covers what the registry does in the packages
line of the release process.

## The registry site

The registry site (the frontend and the `api/` functions, Vercel project `mero-registry`) runs on staging first.
Production runs only a commit that staging has already run.

| Environment | Domain                                | Deployed by                                              | Storage                              |
| ----------- | ------------------------------------- | -------------------------------------------------------- | ------------------------------------ |
| staging     | `apps.staging.cloud.calimero.network` | every merge to `main` (`site-staging.yml`)               | `PREVIEW_REDIS_URL`, `PREVIEW_GCS_*` |
| production  | `apps.calimero.network`               | a reviewed promotion of that commit (`site-promote.yml`) | `REDIS_URL`, `GCS_*`                 |

### What a merge to main does

1. `site-staging.yml` deploys the commit to Vercel's `staging` environment and smoke-checks `/api/healthz`.
2. Production does not change. `vercel.json` turns Vercel's Git deployments off, so no branch deploys on its own.
3. `semantic-release.yml` still runs: it releases `@calimero-network/registry-cli` to npm when the CLI changed, behind
   the `npm-publish` environment. It tags `cli-v*`, which does not start `deploy.yml` (that one listens for `v*`).

### Promote to production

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

### Roll back

`vercel rollback` (or Instant Rollback in the dashboard) to the previous production deployment. That does not rebuild.
Then fix forward on `main`; the fix goes through staging like any other change.

### Storage isolation

Outside production, `shared/storage-env.js` reads only the `PREVIEW_`-prefixed storage variables, and refuses storage
(HTTP 503) when `PREVIEW_REDIS_URL` is missing. Staging's values must point at staging's Redis and bucket; see
[ENV_CONFIG.md](ENV_CONFIG.md).

## Packages: staging, then the same file in production

Apps and products are signed once, published to the staging registry
(`apps.staging.cloud.calimero.network`), tested there, and promoted by
uploading the same signed `.mpk` to production (`apps.calimero.network`).
A version number is picked by a reviewed release PR in the package's repo,
never by the registry. A retry takes the next number.

Before the line starts, the staging registry is wiped once and restarts from
production's numbers: see
[docs/runbooks/staging-registry-wipe.md](docs/runbooks/staging-registry-wipe.md).

## Retention

Redis holds both registries, so each keeps only what the release line needs
(`packages/backend/src/lib/bundle-storage-kv.js`):

- **Production deletes no version.** It is the default: a registry without
  `REGISTRY_ROLE=staging` never prunes.
- **Staging** (`REGISTRY_ROLE=staging`) keeps the newest
  `BUNDLE_KEEP_VERSIONS` (default 5) **unpromoted** versions per package and
  deletes older unpromoted ones on publish. A version is promoted when
  production (`PROMOTED_REGISTRY_URL`, default `https://apps.calimero.network`)
  lists it; promoted versions are kept and do not count. If production cannot
  be read, nothing is deleted.
- **Neither registry deletes a version on the signed deny-list**, at any age:
  it is the record of what was never promoted.
- A prune never deletes a package's last version (that would retire the name).

`node scripts/prune-old-versions.js` applies the same rule to every package
(dry run unless `--apply`) and sweeps bucket binaries no version points at.

## The signed deny-list

A version that reached staging and was never promoted is yanked and added to
a signed deny-list, which this registry and the nodes check.

- `GET /api/deny-list` returns `{ lists: [...] }`, one document per signer,
  exactly as signed. Format and rules: `api/lib/deny-list.js`.
- `PUT /api/deny-list` stores a new list for its signer. The release
  workflow uploads it with its registry API key; the signature, not the
  account, is the authority. A list is refused unless:
  - it verifies (Ed25519 over SHA-256 of `calimero.registry.deny-list.v1\0`
    and the RFC 8785 canonical document), and `signerId` is the key's did:key;
  - its `sequence` is above the stored one for that signer (no rollback);
  - it keeps every stored entry (append-only: nothing is stripped);
  - its signer owns every package it names that this registry knows.
- An entry is then refused on publish (`409 version_denied`), shown as
  yanked everywhere a version is listed, and cannot be unyanked.

The same signed list is uploaded to both registries, so a version denied
after staging can never reach production.

Nodes must check the list too. That change is in core and is not made here:
fetch `GET /api/deny-list`, verify each list against the package's signer
(the one the ApplicationId is derived from), keep the highest sequence seen
per signer and refuse an older one, and refuse to install or upgrade to a
denied `(package, version)`.
