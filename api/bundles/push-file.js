/**
 * V2 Bundle Push-File API (multipart .mpk upload)
 * POST /api/bundles/push-file
 * Accepts a multipart/form-data request with a "bundle" field containing a .mpk file.
 * Extracts manifest.json from the .mpk archive, verifies signature, and stores in KV.
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const busboy = require('busboy');
const tar = require('tar');
const { kv } = require('#api-lib/kv-client');
const { isDenied, DENIED_RESPONSE } = require('#api-lib/deny-list');
const {
  BundleStorageKV,
} = require('@calimero-network/registry-backend/src/lib/bundle-storage-kv');
const {
  validateBundleMetadata,
  isComputeOnly,
  isValidPackageName,
  isValidPackageVersion,
  reservedPackagePrefix,
  isStaffEmail,
  PACKAGE_NAME_REGEX,
  CATEGORIES,
  stripReservedMetadata,
  linkProblems,
} = require('@calimero-network/registry-backend/src/lib/metadata-policy');
const {
  verifyManifest,
  getPublicKeyFromManifest,
  normalizeSignature,
  hybridSignatureRefusal,
} = require('#api-lib/verify');
const {
  resolvePublishPermission,
  getPkg2Org,
  setPkg2Org,
} = require('#api-lib/org-storage');
const {
  storeRefusal,
} = require('@calimero-network/registry-backend/src/lib/bundle-integrity');
const {
  versionOrderRefusal,
} = require('@calimero-network/registry-backend/src/lib/v2-utils');
const {
  devSigningKeyRefusal,
} = require('@calimero-network/registry-backend/src/lib/dev-signing-key');
const {
  stampOwnerEmail,
} = require('@calimero-network/registry-backend/src/lib/package-owner');
const {
  resolveUser,
  rejectUnauthenticated,
  hasCloudScope,
} = require('#api-lib/auth-helpers');
const {
  publishGate,
  finishPublish,
  manifestDigest,
  bundleDigest,
  newPackageVisibility,
} = require('#api-lib/package-records');
const { getUserByEmail } = require('#api-lib/user-storage');
const { isBot, isAdmin } = require('#api-lib/admin-storage');
const {
  autolinkBotPackage,
} = require('@calimero-network/registry-shared/bot-autolink');

// Disable Vercel's default body parser so we can handle multipart ourselves
module.exports.config = {
  api: {
    bodyParser: false,
  },
};

const MAX_BUNDLE_BYTES = 100 * 1024 * 1024;
const MAX_MULTIPART_OVERHEAD_BYTES = 1024 * 1024;

function tooLarge(maxBytes) {
  const err = new Error(
    `Bundle exceeds the ${Math.floor(maxBytes / (1024 * 1024))} MiB limit.`
  );
  err.status = 413;
  err.code = 'payload_too_large';
  return err;
}

let storage;
function getStorage() {
  if (!storage) storage = new BundleStorageKV();
  return storage;
}

/**
 * Parse multipart/form-data and return the first file buffer + filename.
 */
function parseMultipart(req, maxBytes = MAX_BUNDLE_BYTES) {
  return new Promise((resolve, reject) => {
    let bb;
    try {
      bb = busboy({
        headers: req.headers,
        limits: { fileSize: maxBytes + 1, files: 1, fields: 16 },
      });
    } catch (err) {
      return reject(new Error(`Invalid multipart request: ${err.message}`));
    }

    let found = false;
    bb.on('file', (_fieldname, file, info) => {
      if (found) {
        file.resume();
        return;
      }
      found = true;
      let chunks = [];
      file.on('data', chunk => {
        if (chunks) chunks.push(chunk);
      });
      file.on('limit', () => {
        chunks = null;
        reject(tooLarge(maxBytes));
        file.resume();
      });
      file.on('end', () => {
        if (!chunks || file.truncated) return;
        resolve({ buffer: Buffer.concat(chunks), filename: info.filename });
      });
      file.on('error', reject);
    });

    bb.on('error', reject);
    bb.on('finish', () => {
      if (!found) reject(new Error('No file found in multipart upload'));
    });

    req.pipe(bb);
  });
}

/**
 * Find manifest.json recursively in a directory.
 */
function findManifest(dir) {
  const entries = fs.readdirSync(dir, { withFileTypes: true });
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isFile() && e.name === 'manifest.json') return full;
    if (e.isDirectory()) {
      const r = findManifest(full);
      if (r) return r;
    }
  }
  return null;
}

module.exports = async function handler(req, res) {
  // SECURITY: never combine a reflected arbitrary origin with credentials.
  // Reflecting req.headers.origin AND Access-Control-Allow-Credentials: true
  // lets any site read this endpoint's authenticated responses with the
  // victim's cookies. Publishing is either same-origin (the web uploader —
  // cookies flow without CORS) or a CLI Bearer token (no Origin header, no CORS
  // preflight), so cross-site credentialed access is never needed. Drop the
  // credentials flag; the '*' allow-origin below is then safe.
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST')
    return res.status(405).json({ error: 'Method not allowed' });

  let tempDir;
  try {
    // A publish needs an account; see push.js. Checked before the upload is
    // read so an anonymous caller cannot make the server buffer 100 MB.
    // A Cloud publish JWT is accepted too: this is the route the Cloud
    // manager uploads console packages through (see docs/cloud-integration.md).
    const user = await resolveUser(req, { allowCloud: true });
    if (!user?.email) {
      return rejectUnauthenticated(req, res);
    }
    if (user.cloud && !hasCloudScope(user, 'publish')) {
      return res.status(403).json({
        error: 'insufficient_scope',
        message: 'This Cloud token lacks the "publish" scope.',
      });
    }

    const declared = Number(req.headers?.['content-length']);
    if (
      Number.isFinite(declared) &&
      declared > MAX_BUNDLE_BYTES + MAX_MULTIPART_OVERHEAD_BYTES
    ) {
      const err = tooLarge(MAX_BUNDLE_BYTES);
      return res.status(413).json({ error: err.code, message: err.message });
    }

    // Parse multipart
    let buffer, filename;
    try {
      ({ buffer, filename } = await parseMultipart(req));
    } catch (err) {
      const status = err.status === 413 ? 413 : 400;
      return res.status(status).json({
        error: status === 413 ? err.code : 'invalid_request',
        message: err.message,
      });
    }

    if (!filename || !filename.toLowerCase().endsWith('.mpk')) {
      return res.status(400).json({
        error: 'invalid_request',
        message: 'File must be a .mpk bundle.',
      });
    }

    // Write to /tmp and extract
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-push-'));
    const mpkPath = path.join(tempDir, 'bundle.mpk');
    fs.writeFileSync(mpkPath, buffer);

    await tar.x({
      file: mpkPath,
      gzip: true,
      cwd: tempDir,
      filter: name => path.basename(name) === 'manifest.json',
    });

    const manifestPath = findManifest(tempDir);
    if (!manifestPath) {
      return res.status(400).json({
        error: 'invalid_bundle',
        message: 'Bundle must contain manifest.json.',
      });
    }

    const bundleManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

    // Validate required fields
    if (!bundleManifest?.package || !bundleManifest?.appVersion) {
      return res.status(400).json({
        error: 'invalid_manifest',
        message: 'Missing required fields: package, appVersion',
      });
    }

    // Validate the package id and version shape before anything is stored. A
    // malformed id or a non-semver version otherwise reaches storage and breaks
    // ordering/lookup downstream.
    if (!isValidPackageName(bundleManifest.package)) {
      return res.status(400).json({
        error: 'invalid_package_name',
        message: `Package id must be lowercase reverse-DNS (e.g. com.example.app) matching ${PACKAGE_NAME_REGEX}.`,
      });
    }
    if (!isValidPackageVersion(bundleManifest.appVersion)) {
      return res.status(400).json({
        error: 'invalid_version',
        message: `appVersion must be a valid semver version (got "${bundleManifest.appVersion}").`,
      });
    }

    // Require signature
    const sig = normalizeSignature(bundleManifest?.signature);
    if (!sig) {
      return res.status(400).json({
        error: 'missing_signature',
        message: 'Missing signature. All publishes require a valid signature.',
      });
    }

    // Verify signature
    try {
      await verifyManifest(bundleManifest);
    } catch (err) {
      // The verifier failing to run is a server fault, not a bad signature.
      if (err?.code === 'verifier_unavailable') throw err;
      // Ed25519 alone is refused whoever signed it
      // (https://calimero-network.github.io/core/protocol/applications/#hybrid-publisher-signatures).
      const hybrid = hybridSignatureRefusal(err);
      if (hybrid) return res.status(hybrid.status).json(hybrid.body);
      return res.status(400).json({
        error: 'invalid_signature',
        message: err.message || 'Signature verification failed',
      });
    }

    const devKey = devSigningKeyRefusal(bundleManifest);
    if (devKey) return res.status(devKey.status).json(devKey.body);
    // Of what was signed, before the server rewrites any metadata below.
    const signedDigest = manifestDigest(bundleManifest);

    // Look up username so we never store emails as the public author
    const ownerEmail = user.email;
    const profile = await getUserByEmail(user.email);
    // Privacy: never fall back to the email for the public `author` — it is
    // rendered on cards, the detail page and /developers/<author>. A user with
    // no username publishes with no public author (null); the email stays in
    // `_ownerEmail` for ownership only. `author` is optional in the metadata
    // policy, so null does not block the publish.
    const displayAuthor = profile?.username || null;

    const store = getStorage();

    // A deleted name/version is retired, not free: refuse a republish rather
    // than let it silently resurrect the old package's trust, assets and org
    // link (replay-resurrection / name re-registration).
    if (
      await store.isRetired(bundleManifest.package, bundleManifest.appVersion)
    ) {
      return res.status(409).json({
        error: 'name_retired',
        message:
          'This package name or version has been deleted and cannot be re-published.',
      });
    }
    // A version on a signed deny-list was never promoted: it must not come
    // back, here or on the other registry (api/lib/deny-list.js).
    if (await isDenied(kv, bundleManifest.package, bundleManifest.appVersion)) {
      return res.status(409).json(DENIED_RESPONSE);
    }

    const incomingKey = getPublicKeyFromManifest(bundleManifest);
    const versions = await store.getBundleVersions(bundleManifest.package);

    bundleManifest.metadata = bundleManifest.metadata || {};

    // The manifest is signed, so any `metadata._*` the publisher put in
    // (_adminVerified, _ownerEmail) survived verification. Drop them before the
    // server stamps its own below — otherwise a publisher grants themselves the
    // verified badge and a trusted-publisher owner email.
    stripReservedMetadata(bundleManifest);
    // `_ownerKeys` is server-owned too (it decides who may publish next); only
    // the ownership check below may set it.
    delete bundleManifest._ownerKeys;

    // `metadata.author` is display-only and server-derived: it is stamped
    // below from the publishing account's username (or inherited from the
    // package's first version). Whatever the manifest carried is dropped so
    // the stored author always names a registry account.
    delete bundleManifest.metadata.author;

    // Reserve the Calimero package namespace for FIRST publishes only (see the
    // same guard in push.js). Existing packages are governed by the ownership
    // check below, so re-publishing a version is never blocked here; only
    // CREATING a new `com.calimero.*` / `network.calimero.*` package requires a
    // staff email, a site admin, or a registry-managed bot.
    if (versions.length === 0) {
      const reservedPrefix = reservedPackagePrefix(bundleManifest.package);
      if (reservedPrefix) {
        const email = user?.email;
        // A Cloud token is never staff (see push.js).
        const allowed =
          !user.cloud &&
          (isStaffEmail(email) ||
            (!!email && (await isAdmin(email))) ||
            (!!email && (await isBot(email))));
        if (!allowed) {
          return res.status(403).json({
            error: 'reserved_prefix',
            message: `The "${reservedPrefix}" package namespace is reserved for Calimero.`,
          });
        }
      }
    }

    let manifestLatestForGate = null;
    if (versions.length > 0) {
      // Preserve author from oldest version (locked to first publisher)
      const oldestVersion = versions[versions.length - 1];
      const latestVersion = versions[0];
      const manifestOldest = await store.getBundleManifest(
        bundleManifest.package,
        oldestVersion
      );
      const existingAuthor = manifestOldest?.metadata?.author;
      if (existingAuthor) {
        bundleManifest.metadata.author = existingAuthor;
      } else if (ownerEmail) {
        // Public author is the username only; the email is never promoted to
        // `author`.
        if (displayAuthor) bundleManifest.metadata.author = displayAuthor;
      }
      // Ownership (_ownerEmail) is inherited from the existing versions, never
      // taken from the account pushing this version.
      await stampOwnerEmail({
        store,
        manifest: bundleManifest,
        versions,
        publisherEmail: ownerEmail,
        known: { [oldestVersion]: manifestOldest },
      });

      // Check ownership (a package key, or an organization admin/owner)
      const manifestLatest = await store.getBundleManifest(
        bundleManifest.package,
        latestVersion
      );
      // A Cloud publish is checked by publishGate (org + pinned key).
      const permission = user.cloud
        ? { allowed: true, viaOrg: false }
        : await resolvePublishPermission(
            manifestLatest,
            incomingKey,
            bundleManifest.package,
            user?.email
          );
      if (!permission.allowed) {
        return res.status(403).json({
          error: 'not_owner',
          message:
            permission.message ||
            'Only the package owner or an organization admin can publish new versions.',
        });
      }
      // An organization publish keeps the package's existing key set.
      if (permission.viaOrg) bundleManifest._ownerKeys = permission.ownerKeys;
      manifestLatestForGate = manifestLatest;

      const versionRefusal = versionOrderRefusal(
        bundleManifest.appVersion,
        latestVersion
      );
      if (versionRefusal) {
        return res.status(versionRefusal.status).json(versionRefusal.body);
      }
    } else if (ownerEmail) {
      // New package — public author is the username (or nothing when the user
      // has not set one); the email stays private in _ownerEmail.
      if (displayAuthor) bundleManifest.metadata.author = displayAuthor;
      bundleManifest.metadata._ownerEmail = ownerEmail;
    }

    const badLinks = linkProblems(
      bundleManifest.links,
      bundleManifest.frontendAliases
    );
    if (badLinks.length > 0) {
      return res.status(400).json({
        error: 'invalid_links',
        message: badLinks.join(' '),
        problems: badLinks,
      });
    }

    // Metadata policy. THIS IS THE PRODUCTION PATH: Vercel serves these
    // functions, not packages/backend/src/server.js, so a check that exists
    // only in the Fastify server does not run for any real publish.
    // A private compute-only package is never listed, so it needs no listing metadata; going public asks for it.
    const unlisted =
      isComputeOnly(bundleManifest) &&
      newPackageVisibility(user, bundleManifest, req.headers) === 'private';
    const policy = validateBundleMetadata(bundleManifest, {
      isNewPackage: versions.length === 0 && !unlisted,
    });
    if (policy.errors.length > 0) {
      return res.status(400).json({
        error: 'metadata_incomplete',
        message: `This bundle is missing metadata the registry requires of a new package:\n  - ${policy.errors.join('\n  - ')}`,
        problems: policy.errors,
        categories: CATEGORIES,
      });
    }

    // Server-stamped, never publisher-supplied. `_`-prefixed so
    // removeTransientFields drops them before signature verification.
    if (typeof bundleManifest._binary === 'string') {
      bundleManifest._installSize = Math.floor(
        bundleManifest._binary.length / 2
      );
    }
    bundleManifest._publishedAt = new Date().toISOString();

    // Org, namespace, visibility and quotas.
    const gate = await publishGate({
      user,
      pkg: bundleManifest.package,
      versions,
      latestManifest: manifestLatestForGate,
      incomingKey,
      installSize: buffer.length,
      manifest: bundleManifest,
      headers: req.headers,
    });
    if (gate.refusal) {
      return res.status(gate.refusal.status).json(gate.refusal.body);
    }
    const { plan } = gate;
    delete bundleManifest._visibility;

    const overwrite =
      process.env.ALLOW_BUNDLE_OVERWRITE === 'true' ||
      process.env.ALLOW_BUNDLE_OVERWRITE === '1';

    bundleManifest._binary = buffer.toString('hex');
    // Retention (bundle-storage-kv.js): production deletes nothing; staging
    // keeps the newest BUNDLE_KEEP_VERSIONS unpromoted versions, never a
    // denied one. Make room once the bundle has passed every check and before
    // it is written, so a full Redis still has space for it; then trim again
    // (keep = 1, or a publish racing this one).
    await store.storeBundleManifest(bundleManifest, overwrite, {
      beforeWrite: () =>
        store
          .makeRoomFor(bundleManifest.package, bundleManifest.appVersion)
          .catch(err =>
            // eslint-disable-next-line no-console
            console.error(`prune before publish failed: ${err?.message}`)
          ),
    });

    await store.pruneOldVersions(bundleManifest.package).catch(err =>
      // eslint-disable-next-line no-console
      console.error(`prune after publish failed: ${err?.message}`)
    );

    await autolinkBotPackage(
      { isBot, getUserByEmail, getPkg2Org, setPkg2Org },
      ownerEmail,
      bundleManifest.package
    );

    const record = await finishPublish(plan, {
      user,
      incomingKey,
      ownerEmail: bundleManifest.metadata?._ownerEmail || ownerEmail,
      version: bundleManifest.appVersion,
      installSize: buffer.length,
      digests: { manifest: signedDigest, bundle: bundleDigest(buffer) },
    });

    const warnings = [...policy.warnings, ...plan.warnings];
    return res.status(201).json({
      message: 'Bundle published successfully',
      package: bundleManifest.package,
      version: bundleManifest.appVersion,
      installSize: bundleManifest._installSize,
      visibility: record?.visibility || plan.visibility,
      ...(warnings.length ? { warnings } : {}),
    });
  } catch (err) {
    const refused = storeRefusal(err);
    if (refused) return res.status(refused.status).json(refused.body);
    console.error('push-file error:', err);
    return res
      .status(500)
      .json({ error: 'internal_error', message: 'Internal error' });
  } finally {
    if (tempDir && fs.existsSync(tempDir)) {
      try {
        fs.rmSync(tempDir, { recursive: true });
      } catch (_) {
        // ignore cleanup errors
      }
    }
  }
};

module.exports.parseMultipart = parseMultipart;
module.exports.MAX_BUNDLE_BYTES = MAX_BUNDLE_BYTES;
