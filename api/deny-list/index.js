/**
 * Signed deny-list API (api/lib/deny-list.js holds the format and the rules).
 *
 * GET /api/deny-list
 *   Public. `{ lists: [<signed document>, ...] }`, one per signer, each exactly
 *   as its signer signed it. Nodes verify every list themselves against the
 *   package's signer and keep the highest sequence they have seen per signer,
 *   so this registry cannot strip an entry by serving an older list.
 *
 * PUT /api/deny-list
 *   Body: one signed document. Any authenticated account, bots included (the
 *   release workflow uploads with its registry API key), because the signature
 *   is the authority, not the account: the list must verify, move its signer's
 *   sequence forward, keep every stored entry, and be signed by a key that owns
 *   each package it names. Every entry is then refused on publish and shown as
 *   yanked, and cannot be unyanked.
 */

const {
  BundleStorageKV,
} = require('@calimero-network/registry-backend/src/lib/bundle-storage-kv');
const { resolveUser, rejectUnauthenticated } = require('#api-lib/auth-helpers');
const { getOwnerKeys } = require('#api-lib/verify');
const { kv } = require('#api-lib/kv-client');
const {
  DenyListError,
  acceptDenyList,
  readAll,
} = require('#api-lib/deny-list');

let _store;
function getStorage() {
  if (!_store) _store = new BundleStorageKV();
  return _store;
}

/** Owner keys of a package's newest version here, or null if it is unknown. */
async function ownerKeysOf(pkg) {
  const store = getStorage();
  const versions = await store.getBundleVersions(pkg);
  if (!versions || versions.length === 0) return null;
  const latest = await store.getBundleManifest(pkg, versions[0]);
  return latest ? getOwnerKeys(latest) : null;
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  if (req.method === 'OPTIONS') return res.status(200).end();

  if (req.method === 'GET') {
    try {
      res.setHeader('Cache-Control', 'no-store');
      return res.status(200).json({ lists: await readAll(kv) });
    } catch (e) {
      console.error('deny-list: read failed', e);
      return res.status(500).json({ error: 'internal_error' });
    }
  }

  if (req.method !== 'PUT') {
    return res.status(405).json({ error: 'Method not allowed' });
  }

  const user = await resolveUser(req);
  if (!user) return rejectUnauthenticated(req, res);

  let doc = req.body;
  if (typeof doc === 'string') {
    try {
      doc = JSON.parse(doc);
    } catch {
      return res
        .status(400)
        .json({ error: 'invalid_deny_list', message: 'body is not JSON' });
    }
  }

  try {
    const result = await acceptDenyList(kv, doc, ownerKeysOf);
    return res.status(200).json(result);
  } catch (e) {
    if (e instanceof DenyListError) {
      return res.status(e.status).json({ error: e.code, message: e.message });
    }
    console.error('deny-list: accept failed', e);
    return res.status(500).json({ error: 'internal_error' });
  }
};
