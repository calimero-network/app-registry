/**
 * The signed deny-list: versions that were never promoted and must never be
 * installed or published again.
 *
 * A release signs a package once and publishes it to the staging registry; a
 * version that is never promoted to production is yanked and added here. The
 * list is signed by the same key that signs the packages it names, so a
 * registry that is compromised cannot strip an entry: a node that has seen a
 * list keeps its sequence and refuses an older one, and this registry refuses
 * a list that drops an entry or does not move the sequence forward.
 *
 * Document (one per signer):
 *
 *   {
 *     "kind": "calimero.registry.deny-list",
 *     "schema": 1,
 *     "signerId": "did:key:z6Mk...",
 *     "sequence": 3,
 *     "entries": [
 *       { "package": "com.calimero.chat", "version": "3.1.2", "reason": "never promoted" }
 *     ],
 *     "signature": { "algorithm": "ed25519", "publicKey": "<b64url>", "signature": "<b64url>" }
 *   }
 *
 * Signing payload: SHA-256(DENY_LIST_SIGNING_DOMAIN || RFC 8785 canonical JSON
 * of the document without `signature` and `_*` keys), the same construction as
 * a bundle manifest (verify.js) under its own domain tag, so a manifest
 * signature can never stand in for a list signature or the other way round.
 *
 * Storage:
 *   deny-list:<signerId>        the latest accepted signed document (JSON)
 *   deny-lists                  set of signerIds with a stored list
 *   bundle-denied:<pkg>/<ver>   signerId of the list that denies it
 *   bundle-yanked:<pkg>/<ver>   '1', so every existing read path shows it yanked
 */

const crypto = require('crypto');
const canonicalize = require('canonicalize');
const {
  decodePublicKey,
  signerIdForPublicKey,
  verifySignature,
} = require('./verify');

const DENY_LIST_KIND = 'calimero.registry.deny-list';
const DENY_LIST_SCHEMA = 1;
const DENY_LIST_SIGNING_DOMAIN = Buffer.from(
  'calimero.registry.deny-list.v1\0',
  'utf8'
);

const PKG_RE = /^[a-z0-9][a-z0-9.-]*$/;
const VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;
const MAX_ENTRIES = 10000;
const MAX_REASON = 500;

const SET_KEY = 'deny-lists';
const listKey = signerId => `deny-list:${signerId}`;
const deniedKey = (pkg, version) => `bundle-denied:${pkg}/${version}`;
const yankedKey = (pkg, version) => `bundle-yanked:${pkg}/${version}`;

class DenyListError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const entryId = e => `${e.package}/${e.version}`;

/** The bytes the signer signs: domain tag, then the canonical document. */
function signingPayload(doc) {
  const unsigned = { ...doc };
  delete unsigned.signature;
  for (const key of Object.keys(unsigned)) {
    if (key.startsWith('_')) delete unsigned[key];
  }
  const canonical = canonicalize(unsigned);
  if (typeof canonical !== 'string') {
    throw new DenyListError(400, 'invalid_deny_list', 'not canonicalizable');
  }
  return crypto
    .createHash('sha256')
    .update(DENY_LIST_SIGNING_DOMAIN)
    .update(Buffer.from(canonical, 'utf8'))
    .digest();
}

/** Shape checks only; throws DenyListError(400). */
function validateShape(doc) {
  const bad = msg => {
    throw new DenyListError(400, 'invalid_deny_list', msg);
  };
  if (!doc || typeof doc !== 'object' || Array.isArray(doc))
    bad('not an object');
  if (doc.kind !== DENY_LIST_KIND) bad(`kind must be ${DENY_LIST_KIND}`);
  if (doc.schema !== DENY_LIST_SCHEMA)
    bad(`schema must be ${DENY_LIST_SCHEMA}`);
  if (typeof doc.signerId !== 'string' || !doc.signerId.startsWith('did:key:'))
    bad('signerId must be a did:key');
  if (!Number.isSafeInteger(doc.sequence) || doc.sequence < 1)
    bad('sequence must be a positive integer');
  if (!Array.isArray(doc.entries)) bad('entries must be an array');
  if (doc.entries.length > MAX_ENTRIES) bad(`at most ${MAX_ENTRIES} entries`);
  const seen = new Set();
  for (const e of doc.entries) {
    if (!e || typeof e !== 'object') bad('an entry is not an object');
    if (typeof e.package !== 'string' || !PKG_RE.test(e.package))
      bad(`bad package in entry ${JSON.stringify(e)}`);
    if (typeof e.version !== 'string' || !VER_RE.test(e.version))
      bad(`bad version in entry ${JSON.stringify(e)}`);
    if (
      e.reason !== undefined &&
      (typeof e.reason !== 'string' || e.reason.length > MAX_REASON)
    )
      bad(`reason must be a string of at most ${MAX_REASON} characters`);
    const id = entryId(e);
    if (seen.has(id)) bad(`duplicate entry ${id}`);
    seen.add(id);
  }
  const sig = doc.signature;
  if (!sig || sig.algorithm !== 'ed25519' || !sig.publicKey || !sig.signature)
    bad('signature must be { algorithm: "ed25519", publicKey, signature }');
}

/**
 * Verify a signed deny-list document on its own: shape, signature, and that
 * signerId is the signing key's did:key. Returns the document.
 */
async function verifyDenyList(doc) {
  validateShape(doc);
  const { publicKey, signature } = doc.signature;
  let expected;
  try {
    expected = signerIdForPublicKey(decodePublicKey(publicKey));
  } catch (e) {
    throw new DenyListError(400, 'invalid_signature', e.message);
  }
  if (doc.signerId !== expected) {
    throw new DenyListError(
      400,
      'invalid_signature',
      `signerId must be the signing key's did:key (${expected})`
    );
  }
  const ok = await verifySignature(publicKey, signature, signingPayload(doc));
  if (!ok) throw new DenyListError(400, 'invalid_signature', 'bad signature');
  return doc;
}

/**
 * The checks against what this registry already holds:
 *   - the sequence moves forward (no rollback to an older list);
 *   - every entry of the stored list is still there (append-only: no strip);
 *   - the signer owns every package it names that this registry knows
 *     (`ownerKeysOf(pkg)` returns its owner public keys, or null when the
 *     package is unknown here: an unknown package's exact version can be denied
 *     ahead of time, which costs its future owner only that one number).
 */
async function checkAgainstStored(doc, stored, ownerKeysOf) {
  if (stored) {
    if (doc.sequence <= stored.sequence) {
      throw new DenyListError(
        409,
        'stale_sequence',
        `sequence ${doc.sequence} is not above the stored ${stored.sequence}`
      );
    }
    const now = new Set(doc.entries.map(entryId));
    const dropped = stored.entries.map(entryId).filter(id => !now.has(id));
    if (dropped.length > 0) {
      throw new DenyListError(
        409,
        'entries_dropped',
        `a deny-list is append-only; this one drops ${dropped.join(', ')}`
      );
    }
  }
  for (const pkg of new Set(doc.entries.map(e => e.package))) {
    const owners = await ownerKeysOf(pkg);
    if (owners && !owners.includes(doc.signature.publicKey)) {
      throw new DenyListError(
        403,
        'not_owner',
        `the list's signer does not own ${pkg}`
      );
    }
  }
}

async function readStored(kv, signerId) {
  const raw = await kv.get(listKey(signerId));
  if (!raw) return null;
  return typeof raw === 'string' ? JSON.parse(raw) : raw;
}

async function readAll(kv) {
  const signers = (await kv.sMembers(SET_KEY)) || [];
  const lists = [];
  for (const signerId of [...signers].sort()) {
    const doc = await readStored(kv, signerId);
    if (doc) lists.push(doc);
  }
  return lists;
}

/**
 * Accept a list: verify it, check it against the stored one, then store it,
 * mark each entry denied and yanked. Returns { signerId, sequence, added }.
 */
async function acceptDenyList(kv, doc, ownerKeysOf) {
  await verifyDenyList(doc);
  const stored = await readStored(kv, doc.signerId);
  await checkAgainstStored(doc, stored, ownerKeysOf);
  const before = new Set((stored?.entries || []).map(entryId));
  const added = doc.entries.filter(e => !before.has(entryId(e)));
  // Entries first, the document last: a crash between leaves every entry
  // enforced and the old list served, and the same list can be sent again.
  for (const e of doc.entries) {
    await kv.set(deniedKey(e.package, e.version), doc.signerId);
    await kv.set(yankedKey(e.package, e.version), '1');
  }
  await kv.set(listKey(doc.signerId), JSON.stringify(doc));
  await kv.sAdd(SET_KEY, doc.signerId);
  return {
    signerId: doc.signerId,
    sequence: doc.sequence,
    added: added.map(entryId),
  };
}

/** True when a stored deny-list names this exact version. */
async function isDenied(kv, pkg, version) {
  if (!pkg || !version) return false;
  return Boolean(await kv.get(deniedKey(pkg, version)));
}

/** The 409 the publish routes answer with for a denied version. */
const DENIED_RESPONSE = {
  error: 'version_denied',
  message:
    'This version is on a signed deny-list (it was never promoted) and cannot be published. A release takes the next number.',
};

module.exports = {
  DENIED_RESPONSE,
  DENY_LIST_KIND,
  DENY_LIST_SCHEMA,
  DENY_LIST_SIGNING_DOMAIN,
  DenyListError,
  acceptDenyList,
  checkAgainstStored,
  deniedKey,
  isDenied,
  readAll,
  signingPayload,
  verifyDenyList,
};
