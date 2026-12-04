/**
 * Publishes through the real push handler with a real signature (Ed25519 and
 * the hybrid `ed25519+ml-dsa-65` one); every other push test mocks
 * verifyManifest, so this is the one that proves it.
 */

const store = new Map();
const sets = new Map();

const setFor = k => {
  if (!sets.has(k)) sets.set(k, new Set());
  return sets.get(k);
};

const mockKv = {
  get: async k => (store.has(k) ? store.get(k) : null),
  set: async (k, v) => (store.set(k, v), 'OK'),
  setNX: async (k, v) => (store.has(k) ? false : (store.set(k, v), true)),
  del: async k => (store.delete(k) ? 1 : 0),
  incr: async () => 1,
  sAdd: async (k, ...m) => (m.flat().forEach(x => setFor(k).add(String(x))), 1),
  sMembers: async k => [...setFor(k)],
  sIsMember: async (k, m) => setFor(k).has(m),
  sRem: async () => 0,
  hGetAll: async () => ({}),
  hGet: async () => null,
  hSet: async () => 0,
  hDel: async () => 0,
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

jest.mock('../src/lib/blob-store', () => ({
  putBinary: jest.fn(async () => '1'),
  getBinary: jest.fn(async () => null),
  deleteBinary: jest.fn(async () => {}),
}));

const pushHandler = require('../../../api/bundles/push');
const listHandler = require('../../../api/bundles/index');
const {
  generateKeypair,
  signBundle,
  signManifest,
} = require('./helpers/ed25519-helper');
const { TEST_ICON } = require('./helpers/publishable');
const { seedProfile } = require('./helpers/profile');

const PKG = 'com.example.signed-flow';

function manifest(appVersion) {
  return {
    version: '1.0',
    package: PKG,
    appVersion,
    metadata: {
      name: 'Signed Flow',
      description: 'A bundle used to exercise real signature verification.',
      category: 'developer-tools',
      icon: TEST_ICON,
    },
    wasm: { path: 'app.wasm', size: 100, hash: 'abc123' },
  };
}

function makeRes() {
  return {
    statusCode: null,
    body: undefined,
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
    setHeader() {
      return this;
    },
  };
}

async function call(handler, req) {
  const res = makeRes();
  await handler({ headers: {}, ...req }, res);
  return { statusCode: res.statusCode, body: res.body };
}

const PUBLISHER = 'dev@example.com';
const push = (body, headers = { authorization: 'Bearer tok-dev' }) =>
  call(pushHandler, { method: 'POST', body, headers });

let owner;

beforeAll(async () => {
  owner = await generateKeypair();
});

beforeEach(() => {
  store.clear();
  sets.clear();
  store.set('apitoken:tok-dev', JSON.stringify({ email: PUBLISHER }));
  seedProfile(store, PUBLISHER);
});

describe('publishing with a real signature', () => {
  test('an anonymous push is refused, even with a valid signature', async () => {
    // A public signed manifest can be replayed by anyone, so the signature
    // alone must never be enough to publish.
    const pushed = await push(await signBundle(manifest('1.0.0'), owner), {});
    expect(pushed.statusCode).toBe(401);
    expect(pushed.body.error).toBe('unauthorized');
    expect(store.has(`bundle:${PKG}/1.0.0`)).toBe(false);
  });

  test('a signed bundle publishes and is listed', async () => {
    const pushed = await push(await signBundle(manifest('1.0.0'), owner));
    expect(pushed.statusCode).toBe(201);

    const listed = await call(listHandler, {
      method: 'GET',
      query: { package: PKG },
    });
    expect(listed.body.map(b => `${b.package}@${b.appVersion}`)).toEqual([
      `${PKG}@1.0.0`,
    ]);
  });

  test('a manifest changed after signing is rejected', async () => {
    const signed = await signBundle(manifest('1.0.0'), owner);
    signed.metadata.name = 'Tampered';
    const pushed = await push(signed);
    expect(pushed.statusCode).toBe(400);
    expect(pushed.body.error).toBe('invalid_signature');
  });

  test('an unsigned manifest is rejected', async () => {
    const pushed = await push({ ...manifest('1.0.0'), _binary: '00' });
    expect(pushed.statusCode).toBe(400);
    expect(pushed.body.error).toBe('missing_signature');
  });

  test('the owner publishes a new version; another key cannot', async () => {
    await push(await signBundle(manifest('1.0.0'), owner));

    const next = await push(await signBundle(manifest('1.1.0'), owner));
    expect(next.statusCode).toBe(201);

    const intruder = await generateKeypair();
    const taken = await push(await signBundle(manifest('1.2.0'), intruder));
    expect(taken.statusCode).toBe(403);
    expect(taken.body.error).toBe('not_owner');
  });
});

// https://calimero-network.github.io/core/protocol/applications/#hybrid-publisher-signatures
describe('a release signed by Ed25519 alone', () => {
  const ed25519Only = (appVersion, keys) =>
    signBundle(manifest(appVersion), keys, { hybrid: false });

  test('is refused for a new package, and nothing is stored', async () => {
    const pushed = await push(await ed25519Only('1.0.0', owner));
    expect(pushed.statusCode).toBe(403);
    expect(pushed.body.error).toBe('hybrid_signature_required');
    expect(pushed.body.message).toMatch(/meroctl app sign/);
    expect(store.has(`bundle:${PKG}/1.0.0`)).toBe(false);
  });

  test('is refused whoever signs it, the package owner included', async () => {
    expect(
      (await push(await signBundle(manifest('1.0.0'), owner))).statusCode
    ).toBe(201);

    const next = await push(await ed25519Only('1.1.0', owner));
    expect(next.statusCode).toBe(403);
    expect(next.body.error).toBe('hybrid_signature_required');
    const other = await push(
      await ed25519Only('1.1.0', await generateKeypair())
    );
    expect(other.body.error).toBe('hybrid_signature_required');
    expect(store.has(`bundle:${PKG}/1.1.0`)).toBe(false);

    // The same release signed hybrid is taken.
    expect(
      (await push(await signBundle(manifest('1.1.0'), owner))).statusCode
    ).toBe(201);
  });

  test('stored before the cutover, it is still listed', async () => {
    // Releases published before core 1.0.0-rc.41 carry no hybrid signature;
    // the registry keeps serving them (nodes refuse to install them).
    const old = await signManifest(manifest('0.9.0'), owner, { hybrid: false });
    store.set(`bundle:${PKG}/0.9.0`, JSON.stringify({ json: old }));
    setFor(`bundle-versions:${PKG}`).add('0.9.0');
    setFor('bundles:all').add(PKG);

    const listed = await call(listHandler, {
      method: 'GET',
      query: { package: PKG },
    });
    expect(listed.statusCode).toBe(200);
    expect(listed.body.map(b => b.appVersion)).toContain('0.9.0');
  });
});
