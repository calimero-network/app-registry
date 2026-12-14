#!/usr/bin/env node
/**
 * Delete every published version of every package, and its binary, from ONE
 * registry. Written for the one-time staging wipe
 * (docs/runbooks/staging-registry-wipe.md); never run it against production.
 *
 * What goes: each version through BundleStorageKV.deleteBundleVersion (manifest,
 * version index, interface indexes, yank flag, the GCS object), then the
 * package's download counter. The tombstones those deletes write are removed
 * again, so the same names and numbers can be published again. What stays: accounts, API tokens, organizations and their
 * package links, review decisions and assets.
 *
 * Report only unless --apply is given. --apply also needs --confirm with the
 * fingerprint the dry run printed, a hash of every package/version it found:
 * a run pointed at the wrong Redis has a different fingerprint and stops.
 *
 *   node scripts/wipe-bundles.js                                  # dry run
 *   node scripts/wipe-bundles.js --apply --confirm <fingerprint>  # delete
 *
 * Env: REDIS_URL, GCS_BUCKET, GCS_CLIENT_EMAIL, GCS_PRIVATE_KEY (the staging
 * deployment's), as scripts/prune-old-versions.js.
 */
/* eslint-disable no-console */

const REQUIRED_ENV = [
  'REDIS_URL',
  'GCS_BUCKET',
  'GCS_CLIENT_EMAIL',
  'GCS_PRIVATE_KEY',
];

// Never print a credential (see scripts/prune-old-versions.js).
const SECRETS = ['REDIS_URL', 'GCS_PRIVATE_KEY']
  .map(name => process.env[name])
  .filter(Boolean);
function redact(text) {
  let out = String(text).replace(/\/\/[^/@\s]+@/g, '//***@');
  for (const secret of SECRETS) out = out.split(secret).join('***');
  return out;
}
function die(err) {
  console.error(`wipe failed: ${redact(err?.message ?? err)}`);
  process.exit(1);
}

const crypto = require('crypto');
const { kv } = require('../packages/backend/src/lib/kv-client');
const {
  BundleStorageKV,
} = require('../packages/backend/src/lib/bundle-storage-kv');

/** The fingerprint of an inventory: sorted "pkg/version" lines, SHA-256, 16 hex. */
function fingerprint(inventory) {
  const lines = inventory
    .flatMap(({ pkg, versions }) => versions.map(v => `${pkg}/${v}`))
    .sort()
    .join('\n');
  return crypto.createHash('sha256').update(lines).digest('hex').slice(0, 16);
}

/** Returns the process exit code. */
async function main(args = process.argv.slice(2)) {
  const missing = REQUIRED_ENV.filter(v => !process.env[v]);
  if (missing.length) {
    console.error(
      `Refusing to run: missing required env var(s): ${missing.join(', ')}.`
    );
    return 1;
  }
  const APPLY = args.includes('--apply');
  const confirmAt = args.indexOf('--confirm');
  const CONFIRM = confirmAt >= 0 ? args[confirmAt + 1] : null;
  const store = new BundleStorageKV();
  const inventory = [];
  for (const pkg of (await store.getAllBundles()).sort()) {
    inventory.push({ pkg, versions: await store.getBundleVersions(pkg) });
  }
  const versionCount = inventory.reduce((n, p) => n + p.versions.length, 0);
  const print = fingerprint(inventory);

  for (const { pkg, versions } of inventory) {
    console.log(`${pkg}: ${versions.length} version(s) ${versions.join(' ')}`);
  }
  console.log(
    `\n${inventory.length} package(s), ${versionCount} version(s). Fingerprint: ${print}`
  );

  if (!APPLY) {
    console.log(
      `Dry run. To delete exactly these: node scripts/wipe-bundles.js --apply --confirm ${print}`
    );
    return 0;
  }
  if (CONFIRM !== print) {
    console.error(
      `Refusing to delete: --confirm ${CONFIRM ?? '(missing)'} is not this registry's fingerprint ${print}.`
    );
    return 1;
  }

  // deleteBundleVersion tombstones each version, and the package once its last
  // version goes, so a deleted name cannot be re-registered. This wipe must
  // leave the names free for the reseed, so it removes exactly the tombstones it
  // caused and keeps any that were there before.
  const TOMBSTONES = 'bundle-tombstones';
  const tombstoned = async member =>
    Boolean(await kv.sIsMember(TOMBSTONES, member));
  let deleted = 0;
  for (const { pkg, versions } of inventory) {
    const members = [pkg, ...versions.map(v => `${pkg}/${v}`)];
    const before = new Set();
    for (const m of members) if (await tombstoned(m)) before.add(m);
    for (const version of versions) {
      await store.deleteBundleVersion(pkg, version);
      deleted += 1;
    }
    for (const m of members) {
      if (!before.has(m)) await kv.sRem(TOMBSTONES, m);
    }
    await kv.del(`downloads:${pkg.toLowerCase()}`);
  }
  const left = await store.getAllBundles();
  console.log(`Deleted ${deleted} version(s); ${left.length} package(s) left.`);
  return left.length ? 1 : 0;
}

module.exports = { main, fingerprint };

if (require.main === module) {
  process.on('uncaughtException', die);
  process.on('unhandledRejection', die);
  main()
    .then(async code => {
      await kv.quit?.();
      process.exit(code);
    })
    .catch(die);
}
