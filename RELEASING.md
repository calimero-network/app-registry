# Releasing

Two things are released from here: the registry site itself, and the
packages it serves. This file covers what the registry does in the packages
line of the release process.

## The registry site

A merge to `main` deploys to Vercel (`vercel.json`, `git.deploymentEnabled`),
and `semantic-release.yml` versions the CLI, backend and frontend from the
commit messages. A `v*` tag runs `deploy.yml`, which publishes the backend
image.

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
