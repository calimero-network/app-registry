/**
 * Bundle integrity: a published package@version cannot have its binary
 * replaced by replaying its public, signed manifest with other bytes.
 *
 * The attack this pins: download a public .mpk, take its signed manifest.json,
 * and push it back with `_binary` set to an attacker's archive. The signature
 * excludes `_binary`, and the blob used to be written to the bucket BEFORE the
 * "version already exists" refusal, so the swap landed even though the push
 * answered 500.
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tar = require('tar');
const zlib = require('zlib');

const mockKVData = new Map();
const mockKVSets = new Map();

jest.mock('../src/lib/kv-client', () => ({
  kv: {
    set: jest.fn(async (key, value) => {
      mockKVData.set(key, value);
      return 'OK';
    }),
    get: jest.fn(async key => mockKVData.get(key) || null),
    setNX: jest.fn(async (key, value) => {
      if (mockKVData.has(key)) return false;
      mockKVData.set(key, value);
      return true;
    }),
    sAdd: jest.fn(async (key, value) => {
      if (!mockKVSets.has(key)) mockKVSets.set(key, new Set());
      mockKVSets.get(key).add(value);
      return 1;
    }),
    sMembers: jest.fn(async key => Array.from(mockKVSets.get(key) || [])),
  },
}));

const mockBlobs = new Map();
// When each mock blob was written; a test backdates one to make it an orphan.
const mockBlobTimes = new Map();
jest.mock('../src/lib/blob-store', () => ({
  putBinary: jest.fn(async (key, buf, { createOnly, ifGeneration } = {}) => {
    if (
      (createOnly && mockBlobs.has(key)) ||
      (ifGeneration && !mockBlobs.has(key))
    ) {
      const err = new Error(`Blob ${key} already exists`);
      err.code = 'blob_exists';
      throw err;
    }
    mockBlobs.set(key, buf);
    mockBlobTimes.set(key, new Date());
    return ifGeneration ? '2' : '1';
  }),
  statBinary: jest.fn(async key =>
    mockBlobs.has(key)
      ? { generation: '1', updated: mockBlobTimes.get(key) || new Date() }
      : null
  ),
  getBinary: jest.fn(async key => mockBlobs.get(key) || null),
  deleteBinary: jest.fn(async key => {
    mockBlobs.delete(key);
  }),
}));

const blob = require('../src/lib/blob-store');
const { BundleStorageKV } = require('../src/lib/bundle-storage-kv');
const {
  verifyBundleBinary,
  BundleIntegrityError,
  storeRefusal,
} = require('../src/lib/bundle-integrity');
const { generateKeypair, signManifest } = require('./helpers/ed25519-helper');

const sha256 = buf => crypto.createHash('sha256').update(buf).digest('hex');

/** Pack {name: Buffer|string} into a gzip'd tar, in order. */
function pack(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpk-test-'));
  try {
    for (const [name, data] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true });
      fs.writeFileSync(path.join(dir, name), data);
    }
    const out = path.join(dir, 'bundle.mpk');
    tar.c({ gzip: true, file: out, cwd: dir, sync: true }, Object.keys(files));
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** A gzip'd tar with entry names written verbatim, bypassing tar's own path cleanup. */
function rawTar(entries) {
  const blocks = [];
  for (const [name, data] of Object.entries(entries)) {
    const body = Buffer.from(data);
    const header = new tar.Header({
      path: name,
      mode: 0o644,
      size: body.length,
      type: 'File',
      mtime: new Date(0),
    });
    header.encode();
    blocks.push(header.block, body);
    const pad = (512 - (body.length % 512)) % 512;
    if (pad) blocks.push(Buffer.alloc(pad));
  }
  blocks.push(Buffer.alloc(1024));
  return zlib.gzipSync(Buffer.concat(blocks));
}

/** A signed manifest plus the .mpk it describes, the way cargo-mero ships it. */
async function signedBundle(
  keys,
  { version = '1.0.0', extra = {}, wasm = crypto.randomBytes(256) } = {}
) {
  const abi = Buffer.from('{"methods":[]}');
  const manifest = await signManifest(
    {
      version: '1.0',
      package: 'com.example.integrity',
      appVersion: version,
      wasm: { path: 'app.wasm', hash: sha256(wasm), size: wasm.length },
      abi: { path: 'abi.json', hash: sha256(abi), size: abi.length },
      migrations: [],
      ...extra,
    },
    keys
  );
  const files = {
    'manifest.json': JSON.stringify(manifest),
    'app.wasm': wasm,
    'abi.json': abi,
  };
  return { manifest, files, mpk: pack(files) };
}

/** A signed bundle that also ships a frontend, listed under `frontend.files` as cargo-mero writes it. */
async function frontendBundle(keys, scriptPath = 'frontend/assets/app.js') {
  const html = Buffer.from(
    '<!doctype html><script src="assets/app.js"></script>'
  );
  const js = Buffer.from('console.log(1)');
  const art = (p, b) => ({ path: p, hash: sha256(b), size: b.length });
  const { manifest, files } = await signedBundle(keys, {
    extra: {
      frontend: {
        entry: 'frontend/index.html',
        files: [art('frontend/index.html', html), art(scriptPath, js)],
      },
    },
  });
  const all = { ...files, 'frontend/index.html': html, [scriptPath]: js };
  return { manifest, files: all, mpk: pack(all) };
}

describe('verifyBundleBinary', () => {
  let keys;
  beforeAll(async () => {
    keys = await generateKeypair();
  });

  test('accepts the bundle the manifest signed', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    await expect(verifyBundleBinary(manifest, mpk)).resolves.toBeTruthy();
  });

  test('accepts a pushed manifest the server has since stamped', async () => {
    // push.js rewrites metadata.author / _ownerEmail before storage, so the
    // pushed object is no longer byte-identical to the signed one.
    const { manifest, mpk } = await signedBundle(keys);
    const stamped = {
      ...manifest,
      metadata: { author: 'someone', _ownerEmail: 'a@b.c' },
      _publishedAt: 'now',
    };
    await expect(verifyBundleBinary(stamped, mpk)).resolves.toBeTruthy();
  });

  test('refuses a replayed manifest carrying different wasm', async () => {
    const { manifest, files } = await signedBundle(keys);
    const evil = pack({ ...files, 'app.wasm': crypto.randomBytes(256) });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /wasm \(app\.wasm\) does not match its signed sha256/
    );
  });

  test('refuses a swapped abi', async () => {
    const { manifest, files } = await signedBundle(keys);
    const evil = pack({ ...files, 'abi.json': '{"methods":["x"]}' });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /abi \(abi\.json\)/
    );
  });

  test('refuses a file the signed manifest does not reference', async () => {
    const { manifest, files } = await signedBundle(keys);
    const evil = pack({ ...files, 'frontend/index.js': 'alert(1)' });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /does not reference/
    );
  });

  test('accepts the frontend files its signed manifest lists', async () => {
    const { manifest, mpk } = await frontendBundle(keys);
    await expect(verifyBundleBinary(manifest, mpk)).resolves.toBeTruthy();
  });

  test('refuses a swapped frontend file', async () => {
    const { manifest, files } = await frontendBundle(keys);
    const evil = pack({ ...files, 'frontend/assets/app.js': 'alert(1)' });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /frontend file \(frontend\/assets\/app\.js\) does not match its signed/
    );
  });

  test('refuses a frontend file outside frontend/', async () => {
    const { manifest, mpk } = await frontendBundle(keys, 'app.js');
    await expect(verifyBundleBinary(manifest, mpk)).rejects.toThrow(
      /frontend file path "app\.js" is not under frontend\//
    );
  });

  test('a hostile frontend path or service name is a 400, not a crash', async () => {
    const hostile = { toString: 1 };
    const hash = sha256(Buffer.from('x'));
    for (const extra of [
      {
        frontend: {
          entry: 'frontend/index.html',
          files: [{ path: hostile, hash }],
        },
      },
      { services: [{ name: hostile, wasm: { path: hostile, hash } }] },
    ]) {
      const { manifest, mpk } = await signedBundle(keys, { extra });
      await expect(verifyBundleBinary(manifest, mpk)).rejects.toBeInstanceOf(
        BundleIntegrityError
      );
    }
  });

  test('a frontend alone is not a bundle: it still needs a wasm', async () => {
    const { manifest, files } = await frontendBundle(keys);
    const unsigned = { ...manifest };
    delete unsigned.wasm;
    delete unsigned.abi;
    delete unsigned.signature;
    const signed = await signManifest(unsigned, keys);
    const rest = { ...files, 'manifest.json': JSON.stringify(signed) };
    delete rest['app.wasm'];
    delete rest['abi.json'];
    await expect(verifyBundleBinary(signed, pack(rest))).rejects.toThrow(
      /references no wasm artifact or pipeline/
    );
  });

  test('a compute-only package verifies its compute component and pipelines', async () => {
    const compute = Buffer.from('compute component');
    const pipeline = Buffer.from('kind: Pipeline\nname: fanout\n');
    const art = (path, data) => ({
      path,
      hash: sha256(data),
      size: data.length,
    });
    const signed = await signManifest(
      {
        version: '1.0',
        package: 'com.acme.reports',
        appVersion: '1.0.0',
        compute: art('compute.wasm', compute),
        pipelines: [art('pipelines/fanout.yaml', pipeline)],
      },
      keys
    );
    const files = {
      'manifest.json': JSON.stringify(signed),
      'compute.wasm': compute,
      'pipelines/fanout.yaml': pipeline,
    };
    await expect(verifyBundleBinary(signed, pack(files))).resolves.toBeTruthy();
    await expect(
      verifyBundleBinary(
        signed,
        pack({ ...files, 'pipelines/fanout.yaml': Buffer.from('tampered') })
      )
    ).rejects.toThrow(/pipeline .*does not match its signed sha256/);
  });

  test('a package of only pipelines verifies: its steps run registry modules', async () => {
    const pipeline = Buffer.from('kind: Pipeline\nname: document-processing\n');
    const art = (path, data) => ({
      path,
      hash: sha256(data),
      size: data.length,
    });
    const signed = await signManifest(
      {
        version: '1.0',
        package: 'com.acme.invoices',
        appVersion: '1.0.0',
        pipelines: [art('pipelines/document-processing.yaml', pipeline)],
      },
      keys
    );
    const files = {
      'manifest.json': JSON.stringify(signed),
      'pipelines/document-processing.yaml': pipeline,
    };
    await expect(verifyBundleBinary(signed, pack(files))).resolves.toBeTruthy();
  });

  test('a package with neither wasm nor pipelines is refused', async () => {
    const signed = await signManifest(
      {
        version: '1.0',
        package: 'com.acme.empty',
        appVersion: '1.0.0',
        pipelines: [],
      },
      keys
    );
    await expect(
      verifyBundleBinary(
        signed,
        pack({ 'manifest.json': JSON.stringify(signed) })
      )
    ).rejects.toThrow(/references no wasm artifact or pipeline/);
  });

  test('a module package verifies its signed recipes', async () => {
    const compute = Buffer.from('compute component');
    const recipe = Buffer.from('kind: Pipeline\nname: document-processing\n');
    const art = (path, data) => ({
      path,
      hash: sha256(data),
      size: data.length,
    });
    const signed = await signManifest(
      {
        version: '1.0',
        package: 'com.acme.module',
        appVersion: '1.0.0',
        compute: art('compute.wasm', compute),
        recipes: [art('recipes/document-processing.yaml', recipe)],
      },
      keys
    );
    const files = {
      'manifest.json': JSON.stringify(signed),
      'compute.wasm': compute,
      'recipes/document-processing.yaml': recipe,
    };
    await expect(verifyBundleBinary(signed, pack(files))).resolves.toBeTruthy();
    await expect(
      verifyBundleBinary(
        signed,
        pack({
          ...files,
          'recipes/document-processing.yaml': Buffer.from('tampered'),
        })
      )
    ).rejects.toThrow(/recipe .*does not match its signed sha256/);
  });

  test('refuses an archive whose manifest.json was rewritten', async () => {
    const { manifest, files } = await signedBundle(keys);
    const wasm = crypto.randomBytes(256);
    const inner = {
      ...manifest,
      wasm: { path: 'app.wasm', hash: sha256(wasm), size: wasm.length },
    };
    const evil = pack({
      ...files,
      'manifest.json': JSON.stringify(inner),
      'app.wasm': wasm,
    });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /signature does not verify/
    );
  });

  test('refuses an archive signed by someone else', async () => {
    const { manifest } = await signedBundle(keys);
    const other = await signedBundle(await generateKeypair());
    await expect(verifyBundleBinary(manifest, other.mpk)).rejects.toThrow(
      /not signed with the signature that was pushed/
    );
  });

  test('refuses an archive without manifest.json', async () => {
    const { manifest, files } = await signedBundle(keys);
    const noManifest = { ...files };
    delete noManifest['manifest.json'];
    await expect(
      verifyBundleBinary(manifest, pack(noManifest))
    ).rejects.toThrow(/must contain manifest\.json/);
  });

  test('refuses bytes that are not an archive', async () => {
    const { manifest } = await signedBundle(keys);
    await expect(
      verifyBundleBinary(manifest, Buffer.from('not a tarball'))
    ).rejects.toBeInstanceOf(BundleIntegrityError);
  });

  test('accepts ./-prefixed archive entries', async () => {
    const { manifest, files } = await signedBundle(keys);
    const dotted = rawTar(
      Object.fromEntries(
        Object.entries(files).map(([name, data]) => [`./${name}`, data])
      )
    );
    await expect(verifyBundleBinary(manifest, dotted)).resolves.toBeTruthy();
  });

  test.each([
    '../../x.wasm',
    '/abs/x.wasm',
    '..\\..\\x.wasm',
    'C:\\x.wasm',
    'services/../../x.wasm',
  ])('refuses an archive entry named %s', async name => {
    const { manifest, files } = await signedBundle(keys);
    const evil = rawTar({ ...files, [name]: 'x' });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /is not a safe relative path/
    );
  });

  test.each(['../../x.wasm', '/abs/x.wasm', '..\\..\\x.wasm', 'C:\\x.wasm'])(
    'refuses a signed manifest whose wasm.path is %s',
    async wasmPath => {
      const wasm = crypto.randomBytes(64);
      const manifest = await signManifest(
        {
          version: '1.0',
          package: 'com.example.integrity',
          appVersion: '1.0.0',
          wasm: { path: wasmPath, hash: sha256(wasm), size: wasm.length },
          migrations: [],
        },
        keys
      );
      const mpk = rawTar({ 'manifest.json': JSON.stringify(manifest) });
      await expect(verifyBundleBinary(manifest, mpk)).rejects.toThrow(
        /wasm path .* is not a safe relative path/
      );
    }
  );

  test('refuses a signed manifest whose abi.path escapes the bundle', async () => {
    const wasm = crypto.randomBytes(64);
    const abi = Buffer.from('{}');
    const manifest = await signManifest(
      {
        version: '1.0',
        package: 'com.example.integrity',
        appVersion: '1.0.0',
        wasm: { path: 'app.wasm', hash: sha256(wasm), size: wasm.length },
        abi: { path: '../abi.json', hash: sha256(abi), size: abi.length },
        migrations: [],
      },
      keys
    );
    const mpk = rawTar({
      'manifest.json': JSON.stringify(manifest),
      'app.wasm': wasm,
    });
    await expect(verifyBundleBinary(manifest, mpk)).rejects.toThrow(
      /abi path .* is not a safe relative path/
    );
  });

  test('checks every service artifact', async () => {
    const svc = crypto.randomBytes(64);
    const manifest = await signManifest(
      {
        version: '1.0',
        package: 'com.example.services',
        appVersion: '1.0.0',
        services: [
          {
            name: 'lobby',
            wasm: {
              path: 'services/lobby.wasm',
              hash: sha256(svc),
              size: svc.length,
            },
          },
        ],
        migrations: [],
      },
      keys
    );
    const files = {
      'manifest.json': JSON.stringify(manifest),
      'services/lobby.wasm': svc,
    };
    await expect(
      verifyBundleBinary(manifest, pack(files))
    ).resolves.toBeTruthy();
    const evil = pack({
      ...files,
      'services/lobby.wasm': crypto.randomBytes(64),
    });
    await expect(verifyBundleBinary(manifest, evil)).rejects.toThrow(
      /service "lobby" wasm/
    );
  });
});

describe('storeBundleManifest never replaces a published binary', () => {
  let keys;
  let storage;
  beforeAll(async () => {
    keys = await generateKeypair();
  });
  beforeEach(() => {
    mockKVData.clear();
    mockKVSets.clear();
    mockBlobs.clear();
    mockBlobTimes.clear();
    jest.clearAllMocks();
    storage = new BundleStorageKV();
  });

  test('a bundle with a frontend is stored with its binary', async () => {
    const { manifest, mpk } = await frontendBundle(keys);
    await storage.storeBundleManifest({
      ...manifest,
      _binary: mpk.toString('hex'),
    });
    expect(mockBlobs.get('com.example.integrity/1.0.0').equals(mpk)).toBe(true);
  });

  test('a bundle over 4 MiB is stored with its binary', async () => {
    const wasm = crypto.randomBytes(4 * 1024 * 1024);
    const { manifest, mpk } = await signedBundle(keys, { wasm });
    await storage.storeBundleManifest({
      ...manifest,
      _binary: mpk.toString('hex'),
    });
    expect(mockBlobs.get('com.example.integrity/1.0.0').equals(mpk)).toBe(true);
  });

  test.each([
    ['odd length', 'abc'],
    ['a non-hex character', 'abzz'],
    ['empty', ''],
  ])('a binary with %s is refused', async (_why, hex) => {
    const { manifest } = await signedBundle(keys);
    await expect(
      storage.storeBundleManifest({ ...manifest, _binary: hex })
    ).rejects.toBeInstanceOf(BundleIntegrityError);
    expect(blob.putBinary).not.toHaveBeenCalled();
  });

  test('a replay with other bytes is refused before anything is written', async () => {
    const { manifest, files, mpk } = await signedBundle(keys);
    await storage.storeBundleManifest({
      ...manifest,
      _binary: mpk.toString('hex'),
    });
    expect(blob.putBinary).toHaveBeenCalledTimes(1);

    const evil = pack({ ...files, 'app.wasm': crypto.randomBytes(256) });
    await expect(
      storage.storeBundleManifest({
        ...manifest,
        _binary: evil.toString('hex'),
      })
    ).rejects.toBeInstanceOf(BundleIntegrityError);

    expect(blob.putBinary).toHaveBeenCalledTimes(1);
    expect(mockBlobs.get('com.example.integrity/1.0.0').equals(mpk)).toBe(true);
  });

  test('re-pushing the genuine bundle is refused and never touches the bucket', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    const push = () =>
      storage.storeBundleManifest({
        ...manifest,
        _binary: mpk.toString('hex'),
      });
    await push();
    await expect(push()).rejects.toThrow(/already exists/);
    expect(blob.putBinary).toHaveBeenCalledTimes(1);
  });

  test('the bucket write is create-only unless overwrite is configured', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    await storage.storeBundleManifest({
      ...manifest,
      _binary: mpk.toString('hex'),
    });
    expect(blob.putBinary).toHaveBeenCalledWith(
      'com.example.integrity/1.0.0',
      expect.any(Buffer),
      { createOnly: true }
    );
  });

  test('a bucket collision the KV read missed still refuses, and leaves the blob', async () => {
    // A legacy or racing object already in the bucket: the GCS precondition
    // is the backstop, and the existing object must survive.
    const { manifest, mpk } = await signedBundle(keys);
    const original = Buffer.from('original');
    mockBlobs.set('com.example.integrity/1.0.0', original);
    await expect(
      storage.storeBundleManifest({
        ...manifest,
        _binary: mpk.toString('hex'),
      })
    ).rejects.toThrow(/already exists/);
    expect(mockBlobs.get('com.example.integrity/1.0.0')).toBe(original);
    expect(mockKVData.has('bundle:com.example.integrity/1.0.0')).toBe(false);
  });

  test('an old binary with no manifest (a failed publish) is replaced', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    mockBlobs.set('com.example.integrity/1.0.0', Buffer.from('orphan'));
    mockBlobTimes.set(
      'com.example.integrity/1.0.0',
      new Date(Date.now() - 60 * 60 * 1000)
    );
    await storage.storeBundleManifest({
      ...manifest,
      _binary: mpk.toString('hex'),
    });
    expect(blob.putBinary).toHaveBeenLastCalledWith(
      'com.example.integrity/1.0.0',
      expect.any(Buffer),
      { ifGeneration: '1' }
    );
    expect(mockBlobs.get('com.example.integrity/1.0.0').equals(mpk)).toBe(true);
    expect(mockKVData.has('bundle:com.example.integrity/1.0.0')).toBe(true);
  });

  test('a failed manifest write removes the blob it uploaded', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    const { kv } = require('../src/lib/kv-client');
    kv.setNX.mockImplementationOnce(async () => {
      throw new Error('OOM command not allowed');
    });
    await expect(
      storage.storeBundleManifest({
        ...manifest,
        _binary: mpk.toString('hex'),
      })
    ).rejects.toThrow(/OOM/);
    expect(blob.deleteBinary).toHaveBeenCalledWith(
      'com.example.integrity/1.0.0',
      { ifGeneration: '1' }
    );
    expect(mockBlobs.has('com.example.integrity/1.0.0')).toBe(false);
  });

  test('losing the setNX race removes only the blob this call created', async () => {
    const { manifest, mpk } = await signedBundle(keys);
    const { kv } = require('../src/lib/kv-client');
    kv.setNX.mockImplementationOnce(async () => false);
    await expect(
      storage.storeBundleManifest({
        ...manifest,
        _binary: mpk.toString('hex'),
      })
    ).rejects.toThrow(/already exists/);
    expect(blob.deleteBinary).toHaveBeenCalledWith(
      'com.example.integrity/1.0.0',
      { ifGeneration: '1' }
    );
  });

  test('a non-hex binary is refused', async () => {
    const { manifest } = await signedBundle(keys);
    await expect(
      storage.storeBundleManifest({ ...manifest, _binary: 'zz' })
    ).rejects.toBeInstanceOf(BundleIntegrityError);
    expect(blob.putBinary).not.toHaveBeenCalled();
  });
});

describe('storeRefusal', () => {
  test('integrity failures are 400, an existing version is 409', () => {
    expect(storeRefusal(new BundleIntegrityError('x')).status).toBe(400);
    expect(
      storeRefusal(
        new Error('Bundle a@1 already exists. First-come-first-serve policy.')
      ).status
    ).toBe(409);
    expect(storeRefusal(new Error('redis down'))).toBeNull();
  });
});
