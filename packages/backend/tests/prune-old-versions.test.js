/**
 * Retention: production deletes nothing; staging keeps the newest
 * BUNDLE_KEEP_VERSIONS unpromoted versions; a denied version is never deleted.
 */

const mockKv = { get: jest.fn(async () => null) };
jest.mock('../src/lib/kv-client', () => ({
  kv: mockKv,
  isDevelopment: true,
  isProduction: false,
}));

const {
  BundleStorageKV,
  deniedKey,
  keepVersions,
  registryRole,
  promotedVersions,
  selectPrunable,
} = require('../src/lib/bundle-storage-kv');

const STAGING = { REGISTRY_ROLE: 'staging' };

// A fake production list: the versions it serves for com.x.
function production(versions, { ok = true } = {}) {
  return jest.fn(async () => ({
    ok,
    json: async () => versions.map(v => ({ package: 'com.x', appVersion: v })),
  }));
}

function storeWith(versions) {
  const store = new BundleStorageKV();
  store.getBundleVersions = jest.fn(async () => versions);
  store.deleteBundleVersion = jest.fn(async () => {});
  store.bundleExists = jest.fn(async () => false);
  return store;
}

function denied(...keys) {
  mockKv.get.mockImplementation(async k =>
    keys.includes(k.replace(/^bundle-denied:/, '')) ? 'did:key:z6Mk' : null
  );
}

beforeEach(() => {
  mockKv.get.mockReset();
  mockKv.get.mockImplementation(async () => null);
});

describe('deniedKey', () => {
  it('is the key the signed deny-list writes', () => {
    const denyList = require('../../../api/lib/deny-list');
    expect(deniedKey('com.x', '1.0.1')).toBe(
      denyList.deniedKey('com.x', '1.0.1')
    );
  });
});

describe('registryRole', () => {
  it('is staging only when REGISTRY_ROLE says so', () => {
    expect(registryRole({ REGISTRY_ROLE: 'staging' })).toBe('staging');
    expect(registryRole({ REGISTRY_ROLE: ' Staging ' })).toBe('staging');
    expect(registryRole({})).toBe('production');
    expect(registryRole({ REGISTRY_ROLE: 'production' })).toBe('production');
    expect(registryRole({ REGISTRY_ROLE: 'stagin' })).toBe('production');
  });
});

describe('keepVersions', () => {
  it('defaults to 5 and reads BUNDLE_KEEP_VERSIONS', () => {
    expect(keepVersions({})).toBe(5);
    expect(keepVersions({ BUNDLE_KEEP_VERSIONS: '3' })).toBe(3);
    expect(keepVersions({ BUNDLE_KEEP_VERSIONS: '0' })).toBe(0);
    expect(keepVersions({ BUNDLE_KEEP_VERSIONS: 'lots' })).toBe(5);
  });
});

describe('selectPrunable', () => {
  const none = new Set();

  it('drops unpromoted versions past the newest `keep`', () => {
    const versions = ['7', '6', '5', '4', '3', '2', '1'];
    expect(
      selectPrunable(versions, { keep: 5, promoted: none, denied: none })
    ).toEqual(['2', '1']);
  });

  it('keeps promoted versions and does not count them', () => {
    const versions = ['8', '7', '6', '5', '4', '3', '2', '1'];
    const promoted = new Set(['6', '3', '1']);
    // unpromoted: 8 7 5 4 2 -> exactly 5, nothing to drop
    expect(
      selectPrunable(versions, { keep: 5, promoted, denied: none })
    ).toEqual([]);
    expect(
      selectPrunable(versions, { keep: 2, promoted, denied: none })
    ).toEqual(['5', '4', '2']);
  });

  it('never drops a denied version, at any age', () => {
    const versions = ['5', '4', '3', '2', '1'];
    const deniedSet = new Set(['1', '3']);
    expect(
      selectPrunable(versions, { keep: 1, promoted: none, denied: deniedSet })
    ).toEqual(['4', '2']);
  });

  it('never returns every version', () => {
    expect(
      selectPrunable(['2', '1'], { keep: 1, promoted: none, denied: none })
    ).toEqual(['1']);
  });

  it('drops nothing when disabled', () => {
    expect(
      selectPrunable(['3', '2', '1'], { keep: 0, promoted: none, denied: none })
    ).toEqual([]);
  });
});

describe('promotedVersions', () => {
  it("reads production's public list for the package", async () => {
    const fetchImpl = production(['1.0.1', '1.0.0']);
    const got = await promotedVersions('com.x', {}, fetchImpl);
    expect([...got]).toEqual(['1.0.1', '1.0.0']);
    expect(fetchImpl.mock.calls[0][0]).toBe(
      'https://apps.calimero.network/api/bundles?package=com.x&all_versions=true'
    );
  });

  it('honours PROMOTED_REGISTRY_URL', async () => {
    const fetchImpl = production([]);
    await promotedVersions(
      'com.x',
      { PROMOTED_REGISTRY_URL: 'https://prod.example/' },
      fetchImpl
    );
    expect(fetchImpl.mock.calls[0][0]).toMatch(
      /^https:\/\/prod\.example\/api\/bundles\?/
    );
  });

  it('is null when production cannot be read', async () => {
    expect(
      await promotedVersions('com.x', {}, production([], { ok: false }))
    ).toBeNull();
    const throws = jest.fn(async () => {
      throw new Error('ECONNREFUSED');
    });
    expect(await promotedVersions('com.x', {}, throws)).toBeNull();
    const notList = jest.fn(async () => ({ ok: true, json: async () => ({}) }));
    expect(await promotedVersions('com.x', {}, notList)).toBeNull();
  });
});

describe('pruneOldVersions', () => {
  const versions = [
    '1.0.7',
    '1.0.6',
    '1.0.5',
    '1.0.4',
    '1.0.3',
    '1.0.2',
    '1.0.1',
  ];

  it('production deletes nothing', async () => {
    const store = storeWith(versions);
    const fetchImpl = production([]);
    expect(
      await store.pruneOldVersions('com.x', 1, { env: {}, fetchImpl })
    ).toEqual([]);
    expect(store.deleteBundleVersion).not.toHaveBeenCalled();
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('staging deletes unpromoted versions past the newest 5', async () => {
    const store = storeWith(versions);
    const deleted = await store.pruneOldVersions('com.x', 5, {
      env: STAGING,
      fetchImpl: production([]),
    });
    expect(deleted).toEqual(['1.0.2', '1.0.1']);
    expect(store.deleteBundleVersion).toHaveBeenCalledTimes(2);
  });

  it('staging keeps promoted and denied versions', async () => {
    const store = storeWith(versions);
    denied('com.x/1.0.1');
    const deleted = await store.pruneOldVersions('com.x', 3, {
      env: STAGING,
      fetchImpl: production(['1.0.6', '1.0.2']),
    });
    // unpromoted, not denied: 1.0.7 1.0.5 1.0.4 | 1.0.3
    expect(deleted).toEqual(['1.0.3']);
    expect(mockKv.get).toHaveBeenCalledWith('bundle-denied:com.x/1.0.1');
  });

  it('staging deletes nothing when production cannot be read', async () => {
    const store = storeWith(versions);
    const deleted = await store.pruneOldVersions('com.x', 1, {
      env: STAGING,
      fetchImpl: production([], { ok: false }),
    });
    expect(deleted).toEqual([]);
    expect(store.deleteBundleVersion).not.toHaveBeenCalled();
  });

  it('skips a failed delete and keeps going', async () => {
    const store = storeWith(['4', '3', '2', '1']);
    store.deleteBundleVersion.mockImplementation(async (_p, v) => {
      if (v === '2') throw new Error('boom');
    });
    jest.spyOn(console, 'error').mockImplementation(() => {});
    expect(
      await store.pruneOldVersions('com.x', 1, {
        env: STAGING,
        fetchImpl: production([]),
      })
    ).toEqual(['3', '1']);
  });
});

describe('makeRoomFor', () => {
  it('staging leaves keep - 1 unpromoted versions so the new one makes keep', async () => {
    const store = storeWith(['5', '4', '3', '2', '1']);
    expect(
      await store.makeRoomFor('com.x', '6', 5, {
        env: STAGING,
        fetchImpl: production([]),
      })
    ).toEqual(['1']);
  });

  it('a new version production already serves takes no slot', async () => {
    const store = storeWith(['5', '4', '3', '2', '1']);
    expect(
      await store.makeRoomFor('com.x', '6', 5, {
        env: STAGING,
        fetchImpl: production(['6']),
      })
    ).toEqual([]);
  });

  it('never deletes the last version (that would retire the name)', async () => {
    const store = storeWith(['2', '1']);
    expect(
      await store.makeRoomFor('com.x', '3', 1, {
        env: STAGING,
        fetchImpl: production([]),
      })
    ).toEqual(['1']);
    expect(store.deleteBundleVersion).not.toHaveBeenCalledWith('com.x', '2');
  });

  it('does nothing for a version that already exists', async () => {
    const store = storeWith(['5', '4', '3', '2', '1']);
    store.bundleExists = jest.fn(async () => true);
    expect(
      await store.makeRoomFor('com.x', '5', 5, {
        env: STAGING,
        fetchImpl: production([]),
      })
    ).toEqual([]);
    expect(store.deleteBundleVersion).not.toHaveBeenCalled();
  });

  it('does nothing on production or when disabled', async () => {
    const store = storeWith(['5', '4', '3', '2', '1']);
    const fetchImpl = production([]);
    expect(
      await store.makeRoomFor('com.x', '6', 5, { env: {}, fetchImpl })
    ).toEqual([]);
    expect(
      await store.makeRoomFor('com.x', '6', 0, { env: STAGING, fetchImpl })
    ).toEqual([]);
    expect(store.deleteBundleVersion).not.toHaveBeenCalled();
  });
});

describe('storeBundleManifest beforeWrite', () => {
  it('is not called for a bundle refused by its own checks', async () => {
    const store = new BundleStorageKV();
    const beforeWrite = jest.fn();
    await expect(
      store.storeBundleManifest(
        { package: 'com.x', appVersion: '1.0.0', _binary: 'not hex' },
        false,
        { beforeWrite }
      )
    ).rejects.toThrow();
    expect(beforeWrite).not.toHaveBeenCalled();
  });
});
