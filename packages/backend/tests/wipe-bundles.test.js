/**
 * scripts/wipe-bundles.js: the one-time staging wipe
 * (docs/runbooks/staging-registry-wipe.md).
 *
 * Locks in that it deletes nothing without the fingerprint of what it found,
 * that it deletes every version and binary, that it leaves the names free to
 * publish again (no tombstone of its own), and that accounts and earlier
 * tombstones survive.
 */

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
  sRem: async (k, ...m) => {
    let n = 0;
    m.flat().forEach(x => (sets.get(k)?.delete(String(x)) ? n++ : null));
    return n;
  },
  sIsMember: async (k, m) => (sets.get(k)?.has(String(m)) ? 1 : 0),
  scanKeys: async () => [],
};

jest.mock('../src/lib/kv-client', () => ({
  kv: mockKv,
  isDevelopment: true,
  isProduction: false,
}));

const mockDeleted = [];
jest.mock('../src/lib/blob-store', () => ({
  ...jest.requireActual('../src/lib/blob-store'),
  deleteBinary: async key => {
    mockDeleted.push(key);
  },
}));

for (const v of ['REDIS_URL', 'GCS_BUCKET', 'GCS_CLIENT_EMAIL']) {
  process.env[v] = process.env[v] || 'test';
}
process.env.GCS_PRIVATE_KEY = process.env.GCS_PRIVATE_KEY || 'test';

const { main } = require('../../../scripts/wipe-bundles');

function seed() {
  store.clear();
  sets.clear();
  mockDeleted.length = 0;
  const packages = {
    'com.calimero.chat': ['3.1.0', '3.1.1'],
    'com.example.app': ['0.0.1'],
  };
  sets.set('bundles:all', new Set(Object.keys(packages)));
  for (const [pkg, versions] of Object.entries(packages)) {
    sets.set(`bundle-versions:${pkg}`, new Set(versions));
    for (const v of versions) {
      store.set(
        `bundle:${pkg}/${v}`,
        JSON.stringify({ json: { package: pkg, appVersion: v } })
      );
      store.set(`bundle-yanked:${pkg}/${v}`, '1');
    }
    store.set(`downloads:${pkg}`, '7');
  }
  // Retired before the wipe: must stay retired.
  sets.set('bundle-tombstones', new Set(['com.old.gone']));
  store.set('user:someone', '{"email":"someone@example.com"}');
}

let log;
beforeEach(() => {
  seed();
  log = [];
  jest.spyOn(console, 'log').mockImplementation(m => log.push(String(m)));
  jest.spyOn(console, 'error').mockImplementation(m => log.push(String(m)));
});
afterEach(() => jest.restoreAllMocks());

const printed = () =>
  log.join('\n').match(/Fingerprint: ([0-9a-f]{16})/)?.[1] ?? null;

test('a dry run deletes nothing and prints a fingerprint', async () => {
  expect(await main([])).toBe(0);
  expect(printed()).toMatch(/^[0-9a-f]{16}$/);
  expect(sets.get('bundles:all').size).toBe(2);
  expect(mockDeleted).toEqual([]);
});

test('--apply without the right fingerprint deletes nothing', async () => {
  expect(await main(['--apply'])).toBe(1);
  expect(await main(['--apply', '--confirm', '0000000000000000'])).toBe(1);
  expect(sets.get('bundles:all').size).toBe(2);
  expect(mockDeleted).toEqual([]);
});

test('--apply with the fingerprint deletes every version and frees the names', async () => {
  await main([]);
  const print = printed();
  expect(await main(['--apply', '--confirm', print])).toBe(0);

  expect(sets.get('bundles:all').size).toBe(0);
  expect([...store.keys()].filter(k => k.startsWith('bundle'))).toEqual([]);
  expect(store.has('downloads:com.calimero.chat')).toBe(false);
  expect(mockDeleted.sort()).toEqual([
    'com.calimero.chat/3.1.0',
    'com.calimero.chat/3.1.1',
    'com.example.app/0.0.1',
  ]);
  // The wipe's own tombstones are gone; the earlier one stays.
  expect([...sets.get('bundle-tombstones')]).toEqual(['com.old.gone']);
  // Accounts are kept.
  expect(store.has('user:someone')).toBe(true);
});
