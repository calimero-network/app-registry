# Runbook: the one-time staging registry wipe

The packages line signs each package once, publishes it to the staging
registry, and promotes the same file to production. Versions come from
reviewed release PRs, not from each registry's "latest + 1". Before that line
starts, the staging registry is wiped once, with notice to its users, and
restarts from production's numbers (release-process spec, phase 0 item 17).

Run this once. It touches only staging (`apps.staging.cloud.calimero.network`);
production is read, never written.

## What changes for staging users

- Every package version on staging is deleted, with its binary.
- Accounts, API tokens, organizations, package-to-organization links, review
  decisions and assets are kept.
- Staging then holds production's newest public version of every package, as
  the same signed files. Private packages are not copied.
- From then on, a version reaches staging only through a release PR; a
  version that is never promoted is yanked and denied (see `RELEASING.md`).

## Steps

1. **Notice.** Tell staging users the date, what is deleted, what is kept, and
   that a version they need again must be re-published from a release PR.
   The notice period is not set by the spec: agree it before sending.
2. **Freeze publishing to staging.** Confirm nothing publishes during the
   window: in `calimero-network/apps`, the repository variable
   `RELEASE_COMPONENTS_ON_PUSH` is not `true` and no Release run is in
   progress; in mdma, no products release is merged or dispatched.
3. **Record what is there.** With the staging deployment's env (`REDIS_URL`,
   `GCS_BUCKET`, `GCS_CLIENT_EMAIL`, `GCS_PRIVATE_KEY`), run the dry run and keep
   its output with the change record:
   `node scripts/wipe-bundles.js > staging-before-wipe.txt`
   Check the package count against `GET /api/bundles` on staging. If the
   storage provider offers a snapshot, take one now (not verified which
   provider or tooling the staging Redis uses).
4. **Wipe.** Use the fingerprint the dry run printed:
   `node scripts/wipe-bundles.js --apply --confirm <fingerprint>`
   It refuses if the fingerprint does not match what it finds, so a run
   pointed at production's Redis stops. Afterwards
   `curl -fsS https://apps.staging.cloud.calimero.network/api/bundles` returns `[]`.
5. **Reseed from production.** Dry run, then copy, with a staging bot API key:
   `scripts/reseed-staging.sh`
   `STAGING_REGISTRY_API_KEY=... scripts/reseed-staging.sh --apply`
   A re-run skips what is already there.
6. **Check.** For every public package, staging's newest version equals
   production's:
   `diff <(curl -fsS https://apps.calimero.network/api/bundles | jq -r '.[] | "\(.package) \(.appVersion)"' | sort) <(curl -fsS https://apps.staging.cloud.calimero.network/api/bundles | jq -r '.[] | "\(.package) \(.appVersion)"' | sort)`
7. **Unfreeze.** Turn the apps Release back on and announce that staging is
   open.

## If it goes wrong

- The wipe stops part way: run the dry run again and apply its new
  fingerprint. Deleted versions are gone; there is no undo short of a
  storage snapshot.
- The reseed stops part way: re-run it; it skips what it already copied.
- A package will not copy (`name_retired`, `reserved_prefix`, a signer
  mismatch): fix that package by hand and re-run. The wipe removes only the
  tombstones it wrote itself, so a name retired before the wipe stays retired.
