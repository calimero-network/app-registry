/**
 * The signed deny-list (api/lib/deny-list.js, api/deny-list/index.js).
 *
 * A version that is signed and staged but never promoted is yanked and added
 * to a list its signer signs. These lock in what makes that list worth having:
 * a real signature under its own domain tag, no rollback, no stripped entry,
 * no entry for a package the signer does not own, and a denied version that
 * can be neither published nor unyanked.
 *
 * Real Ed25519 keys and the real verifier; an in-memory Redis stand-in.
 */

const crypto = require('crypto');

const store = new Map();
const sets = new Map();
const mockKv = {
  get: async k => (store.has(k) ? store.get(k) : null),
  set: async (k, v) => (store.set(k, v), 'OK'),
  del: async k => (store.delete(k) ? 1 : 0),
  sMembers: async k => (sets.has(k) ? [...sets.get(k)] : []),
  sAdd: async (k, ...m) => {
    if (!sets.has(k)) sets.set(k, new Set());
    m.flat().forEach(x => sets.get(k).add(String(x)));
    return m.length;
  },
  sRem: async (k, m) => (sets.get(k)?.delete(String(m)) ? 1 : 0),
  sIsMember: async (k, m) => (sets.get(k)?.has(String(m)) ? 1 : 0),
  scanKeys: async () => [],
};

jest.mock('../src/lib/kv-client', () => ({
  kv: mockKv,
  isDevelopment: true,
  isProduction: false,
}));
jest.mock('../../../api/lib/kv-client', () => ({
  kv: mockKv,
  isDevelopment: true,
  isProduction: false,
}));

const OWNER = 'owner@example.com';
jest.mock('../../../api/lib/auth-helpers', () => {
  const actual = jest.requireActual('../../../api/lib/auth-helpers');
  const user = r => {
    const email = r.headers?.['x-test-user'];
    return email ? { id: email, email } : null;
  };
  return {
    ...actual,
    resolveUser: async r => user(r),
    requireAuth: async (r, res) => {
      const u = user(r);
      if (!u) res.status(401).json({ error: 'unauthenticated' });
      return u;
    },
    canManagePackage: async (_p, _m, u) => u?.email === OWNER,
  };
});

const {
  signingPayload,
  verifyDenyList,
  isDenied,
} = require('../../../api/lib/deny-list');
const { signerIdForPublicKey } = require('../../../api/lib/verify');
const denyListHandler = require('../../../api/deny-list/index');
const yankHandler = require('../../../api/bundles/[package]/[version]/yank');

function makeKey() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const x = publicKey.export({ format: 'jwk' }).x;
  return {
    privateKey,
    publicKey: x,
    signerId: signerIdForPublicKey(Buffer.from(x, 'base64url')),
  };
}

function sign(key, { sequence, entries, signerId = key.signerId }) {
  const doc = {
    kind: 'calimero.registry.deny-list',
    schema: 1,
    signerId,
    sequence,
    entries,
  };
  const sig = crypto.sign(null, signingPayload(doc), key.privateKey);
  return {
    ...doc,
    signature: {
      algorithm: 'ed25519',
      publicKey: key.publicKey,
      signature: sig.toString('base64url'),
    },
  };
}

function makeRes() {
  return {
    statusCode: null,
    body: undefined,
    headers: {},
    status(c) {
      this.statusCode = c;
      return this;
    },
    json(p) {
      this.body = p;
      return this;
    },
    end() {
      return this;
    },
    setHeader(k, v) {
      this.headers[k.toLowerCase()] = v;
      return this;
    },
  };
}

async function put(doc, user = 'bot@calimero.network') {
  const res = makeRes();
  await denyListHandler(
    { method: 'PUT', body: doc, headers: user ? { 'x-test-user': user } : {} },
    res
  );
  return res;
}

async function get() {
  const res = makeRes();
  await denyListHandler({ method: 'GET', headers: {} }, res);
  return res;
}

const PKG = 'com.calimero.chat';
const OTHER = 'com.example.other';

function seedPackage(pkg, ownerKey) {
  sets.set(`bundle-versions:${pkg}`, new Set(['3.1.1']));
  store.set(
    `bundle:${pkg}/3.1.1`,
    JSON.stringify({
      json: {
        package: pkg,
        appVersion: '3.1.1',
        signature: {
          algorithm: 'ed25519',
          publicKey: ownerKey.publicKey,
          signature: 'unused',
        },
      },
    })
  );
}

let key;
let stranger;
beforeEach(() => {
  store.clear();
  sets.clear();
  key = makeKey();
  stranger = makeKey();
  seedPackage(PKG, key);
  seedPackage(OTHER, stranger);
});

const ENTRY = { package: PKG, version: '3.1.2', reason: 'never promoted' };

describe('verifyDenyList', () => {
  test('accepts a list signed by its signerId', async () => {
    await expect(
      verifyDenyList(sign(key, { sequence: 1, entries: [ENTRY] }))
    ).resolves.toBeTruthy();
  });

  test('rejects a tampered entry', async () => {
    const doc = sign(key, { sequence: 1, entries: [ENTRY] });
    doc.entries = [];
    await expect(verifyDenyList(doc)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
  });

  test('rejects a signerId that is not the signing key', async () => {
    const doc = sign(key, {
      sequence: 1,
      entries: [ENTRY],
      signerId: stranger.signerId,
    });
    await expect(verifyDenyList(doc)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
  });

  test('a bundle-manifest signature over the same bytes does not verify', async () => {
    // Same canonical document, signed under the manifest domain instead.
    const doc = sign(key, { sequence: 1, entries: [ENTRY] });
    const unsigned = { ...doc };
    delete unsigned.signature;
    const manifestPayload = crypto
      .createHash('sha256')
      .update(Buffer.from('calimero.bundle.manifest.v1\0', 'utf8'))
      .update(Buffer.from(require('canonicalize')(unsigned), 'utf8'))
      .digest();
    doc.signature.signature = crypto
      .sign(null, manifestPayload, key.privateKey)
      .toString('base64url');
    await expect(verifyDenyList(doc)).rejects.toMatchObject({
      code: 'invalid_signature',
    });
  });

  test('rejects duplicate entries and bad versions', async () => {
    await expect(
      verifyDenyList(sign(key, { sequence: 1, entries: [ENTRY, ENTRY] }))
    ).rejects.toMatchObject({ code: 'invalid_deny_list' });
    await expect(
      verifyDenyList(
        sign(key, { sequence: 1, entries: [{ package: PKG, version: 'x' }] })
      )
    ).rejects.toMatchObject({ code: 'invalid_deny_list' });
  });
});

describe('PUT /api/deny-list', () => {
  test('needs an account', async () => {
    const res = await put(sign(key, { sequence: 1, entries: [ENTRY] }), null);
    expect(res.statusCode).toBe(401);
  });

  test('stores the list, denies and yanks its entries, and serves it as signed', async () => {
    const doc = sign(key, { sequence: 1, entries: [ENTRY] });
    const res = await put(doc);
    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({
      signerId: key.signerId,
      sequence: 1,
      added: [`${PKG}/3.1.2`],
    });
    expect(await isDenied(mockKv, PKG, '3.1.2')).toBe(true);
    expect(store.get(`bundle-yanked:${PKG}/3.1.2`)).toBe('1');
    const listed = await get();
    expect(listed.statusCode).toBe(200);
    expect(listed.body.lists).toEqual([doc]);
  });

  test('refuses a sequence that does not move forward (rollback)', async () => {
    expect(
      (await put(sign(key, { sequence: 2, entries: [ENTRY] }))).statusCode
    ).toBe(200);
    const res = await put(sign(key, { sequence: 2, entries: [ENTRY] }));
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('stale_sequence');
  });

  test('refuses a list that drops an entry (strip)', async () => {
    const second = { package: PKG, version: '3.1.3' };
    expect(
      (await put(sign(key, { sequence: 1, entries: [ENTRY, second] })))
        .statusCode
    ).toBe(200);
    const res = await put(sign(key, { sequence: 2, entries: [second] }));
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('entries_dropped');
    expect(await isDenied(mockKv, PKG, '3.1.2')).toBe(true);
  });

  test('refuses an entry for a package another key owns', async () => {
    const res = await put(
      sign(key, {
        sequence: 1,
        entries: [{ package: OTHER, version: '1.0.0' }],
      })
    );
    expect(res.statusCode).toBe(403);
    expect(res.body.error).toBe('not_owner');
    expect(await isDenied(mockKv, OTHER, '1.0.0')).toBe(false);
  });

  test('accepts an exact version of a package this registry does not know', async () => {
    const res = await put(
      sign(key, {
        sequence: 1,
        entries: [{ package: 'com.calimero.new', version: '0.1.0' }],
      })
    );
    expect(res.statusCode).toBe(200);
    expect(await isDenied(mockKv, 'com.calimero.new', '0.1.0')).toBe(true);
  });

  test('keeps one list per signer', async () => {
    expect(
      (await put(sign(key, { sequence: 1, entries: [ENTRY] }))).statusCode
    ).toBe(200);
    expect(
      (
        await put(
          sign(stranger, {
            sequence: 1,
            entries: [{ package: OTHER, version: '9.9.9' }],
          })
        )
      ).statusCode
    ).toBe(200);
    expect((await get()).body.lists.map(l => l.signerId).sort()).toEqual(
      [key.signerId, stranger.signerId].sort()
    );
  });
});

describe('a denied version stays yanked', () => {
  test('unyank is refused', async () => {
    store.set(
      `bundle:${PKG}/3.1.2`,
      JSON.stringify({ json: { package: PKG, appVersion: '3.1.2' } })
    );
    expect(
      (await put(sign(key, { sequence: 1, entries: [ENTRY] }))).statusCode
    ).toBe(200);
    const res = makeRes();
    await yankHandler(
      {
        method: 'POST',
        query: { package: PKG, version: '3.1.2' },
        body: { yanked: false },
        headers: { 'x-test-user': OWNER },
      },
      res
    );
    expect(res.statusCode).toBe(409);
    expect(res.body.error).toBe('version_denied');
    expect(store.get(`bundle-yanked:${PKG}/3.1.2`)).toBe('1');
  });
});
