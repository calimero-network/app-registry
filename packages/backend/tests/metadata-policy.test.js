/**
 * Upload-time metadata policy.
 *
 * The assertions that matter are the ones about what a check CANNOT be:
 *
 *  - "has a non-empty icon field" is not an icon check. cargo-mero's
 *    `icon = "default"` sentinel resolves to a real, valid, 512x512 PNG — it is
 *    just the same PNG for every app that sets it. Only a content hash
 *    separates it from a real mark.
 *  - Grandfathering has to be tested from both sides. A rule that fails a new
 *    package but silently also fails an existing one breaks two live apps'
 *    release path, which is exactly what the isNewPackage flag exists to avoid.
 */

const crypto = require('crypto');
const zlib = require('zlib');
const {
  CATEGORIES,
  PLACEHOLDER_ICON_SHA256,
  validateBundleMetadata,
  linkProblems,
  resolveCategory,
  iconProblems,
  isValidPackageName,
  isValidPackageVersion,
  reservedPackagePrefix,
  isStaffEmail,
  stripReservedMetadata,
  isComputeOnly,
} = require('../src/lib/metadata-policy');

/** A real, minimal PNG of the requested size — not a stub with a faked header. */
function png(width, height) {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(zlib.crc32 ? zlib.crc32(body) >>> 0 : 0);
    return Buffer.concat([len, body, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  const raw = Buffer.alloc(height * (width * 4 + 1)); // filter byte + row
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

const dataUri = buf => `data:image/png;base64,${buf.toString('base64')}`;
const goodIcon = dataUri(png(512, 512));

const completeManifest = () => ({
  package: 'com.example.app',
  appVersion: '1.0.0',
  metadata: {
    name: 'Example',
    description: 'An example application that does a specific useful thing.',
    icon: goodIcon,
    category: 'productivity',
    license: 'MIT',
  },
});

describe('category vocabulary', () => {
  it('is closed, lowercase and kebab-case', () => {
    for (const c of CATEGORIES) expect(c).toMatch(/^[a-z]+(-[a-z]+)*$/);
    expect(new Set(CATEGORIES).size).toBe(CATEGORIES.length);
  });

  it('is exactly the ten the bundler knows', () => {
    // cargo-mero holds the same list in tools/cargo-mero/src/meta.rs with its
    // own copy of this assertion. The two cannot be checked against each other
    // across repos, so each side fails loudly when edited alone.
    expect(CATEGORIES).toEqual([
      'games',
      'productivity',
      'communication',
      'social',
      'art-design',
      'media',
      'planning',
      'security',
      'utilities',
      'developer-tools',
    ]);
  });

  it('accepts every category in the vocabulary', () => {
    // Guards the validator against the list: a value could be added and still
    // be rejected if the check stopped consulting CATEGORIES.
    for (const category of CATEGORIES) {
      const m = completeManifest();
      m.metadata.category = category;
      const { errors } = validateBundleMetadata(m, { isNewPackage: true });
      expect({ category, errors }).toEqual({ category, errors: [] });
    }
  });

  it('rejects a category outside the vocabulary', () => {
    const m = completeManifest();
    m.metadata.category = 'gamez';
    const { errors } = validateBundleMetadata(m, { isNewPackage: true });
    expect(errors.join(' ')).toMatch(/not a known category/);
  });

  it('reads category from metadata.category', () => {
    expect(resolveCategory({ category: 'Games' })).toEqual({
      value: 'games',
      source: 'category',
    });
  });

  it('falls back to a tag naming a category, until cargo-mero carries the field', () => {
    // cargo-mero's [package.metadata.calimero] reader is deny_unknown_fields,
    // so `category` cannot be declared yet. Without this fallback the rule
    // would be unsatisfiable by any publisher.
    expect(resolveCategory({ tags: ['multiplayer', 'games'] })).toEqual({
      value: 'games',
      source: 'tags',
    });
  });

  it('does not invent a category from an unrelated tag', () => {
    expect(resolveCategory({ tags: ['crdt', 'sandbox'] }).value).toBeNull();
  });
});

describe('icon', () => {
  it('accepts a square 512 PNG', () => {
    expect(iconProblems(goodIcon)).toEqual([]);
  });

  it('rejects a missing icon', () => {
    expect(iconProblems(undefined)[0]).toMatch(/missing/);
    expect(iconProblems('')[0]).toMatch(/missing/);
  });

  it('rejects a placeholder by content hash, though it is a perfectly valid PNG', () => {
    // The whole point: the placeholder is well-formed, square and large
    // enough. Only its hash separates it from a real mark, which is why two
    // apps shipped cargo-mero's generic icon for months with nothing noticing.
    const buf = png(512, 512);
    const hash = crypto.createHash('sha256').update(buf).digest('hex');

    expect(iconProblems(dataUri(buf))).toEqual([]); // accepted as a normal icon
    const problems = iconProblems(dataUri(buf), { placeholderHashes: [hash] });
    expect(problems.join(' ')).toMatch(/placeholder mark/);
  });

  it('pins the hash of the asset cargo-mero actually ships', () => {
    // core/tools/cargo-mero/assets/default-icon.png, 43,368 bytes. If cargo-mero
    // changes the asset this constant goes stale silently, so it is asserted
    // rather than merely declared.
    expect(PLACEHOLDER_ICON_SHA256).toBe(
      '46eb3850c27882edfce83e0f9c944744836ec3ce9ffc71a2717405afdafe0f31'
    );
  });

  it('rejects an icon below the desktop launcher size', () => {
    const problems = iconProblems(dataUri(png(256, 256)));
    expect(problems.join(' ')).toMatch(/at least 512x512/);
  });

  it('rejects a non-square icon', () => {
    const problems = iconProblems(dataUri(png(512, 256)));
    expect(problems.join(' ')).toMatch(/must be square/);
  });

  it('rejects a URL instead of inline bytes', () => {
    const problems = iconProblems('https://example.com/icon.png');
    expect(problems[0]).toMatch(/not an inline data URI/);
  });

  it('reports every problem at once, not one per round trip', () => {
    // A publisher fixing one field per upload is why these flows feel hostile.
    const manifest = { metadata: { name: '', description: '', icon: '' } };
    const { errors } = validateBundleMetadata(manifest, { isNewPackage: true });
    expect(errors.length).toBeGreaterThanOrEqual(4); // name, description, icon, category
  });
});

describe('grandfathering', () => {
  it('blocks a new package that is incomplete', () => {
    const m = completeManifest();
    delete m.metadata.icon;
    const { errors } = validateBundleMetadata(m, { isNewPackage: true });
    expect(errors.join(' ')).toMatch(/icon/);
  });

  it('lets an existing package publish, and tells it what it owes', () => {
    // mero-ar and mero-tag are live with no icon. Hard-failing them would
    // break their release path to fix data that is already published.
    const m = completeManifest();
    delete m.metadata.icon;
    const { errors, warnings } = validateBundleMetadata(m, {
      isNewPackage: false,
    });
    expect(errors).toEqual([]);
    expect(warnings.join(' ')).toMatch(/icon/);
  });

  it('passes a complete new package with no warnings', () => {
    const { errors, warnings } = validateBundleMetadata(completeManifest(), {
      isNewPackage: true,
    });
    expect(errors).toEqual([]);
    expect(warnings).toEqual([]);
  });

  it('treats a missing license as advisory, never blocking', () => {
    // Only 2 of 20 published bundles set one; an error here fails eighteen apps.
    const m = completeManifest();
    delete m.metadata.license;
    const { errors, warnings } = validateBundleMetadata(m, {
      isNewPackage: true,
    });
    expect(errors).toEqual([]);
    expect(warnings.join(' ')).toMatch(/license/);
  });
});

describe('description', () => {
  it('rejects a description that just restates the name', () => {
    const m = completeManifest();
    m.metadata.description = 'Example';
    const { errors } = validateBundleMetadata(m, { isNewPackage: true });
    expect(errors.join(' ')).toMatch(/at least 20/);
  });
});

describe('server-stamped fields on the wire', () => {
  const { createBundleSanitizers } = require('../src/lib/bundle-sanitize');
  const { sanitizeBundle } = createBundleSanitizers({ get: async () => null });

  it('exposes installSize and publishedAt under public names', async () => {
    const out = await sanitizeBundle({
      package: 'com.example.app',
      metadata: {},
      _installSize: 188900,
      _publishedAt: '2026-09-10T13:29:32.112Z',
    });
    expect(out.installSize).toBe(188900);
    expect(out.publishedAt).toBe('2026-09-10T13:29:32.112Z');
  });

  it('does not put the storage-side `_` spellings on the wire', async () => {
    // The sanitizers spread `...bundle`, so these ride along unless overridden.
    // JSON is the actual contract Fastify serialises, so assert on that rather
    // than on the in-memory object.
    const out = await sanitizeBundle({
      package: 'com.example.app',
      metadata: {},
      _installSize: 1,
      _publishedAt: '2026-09-10T00:00:00.000Z',
    });
    const wire = JSON.parse(JSON.stringify(out));
    expect(Object.keys(wire).filter(k => k.startsWith('_'))).toEqual([]);
  });

  it('reports null, not zero, for bundles published before the policy', async () => {
    const out = await sanitizeBundle({
      package: 'com.example.app',
      metadata: {},
    });
    expect(out.installSize).toBeNull();
    expect(out.publishedAt).toBeNull();
  });
});

describe('every publish path enforces the policy', () => {
  // WHY THIS EXISTS
  //
  // The policy first shipped only in packages/backend/src/server.js. That
  // Fastify server is the LOCAL dev server — production is Vercel, which
  // serves the handlers under api/. So the check passed every local test and
  // ran for no real publish: com.calimero.mdtest-description@0.0.1 published
  // to production with no description at all.
  //
  // Asserting on the two known files would not have caught it either, since
  // the miss was not knowing they existed. This derives the list instead:
  // anything that writes a bundle must also validate one.
  const fs = require('fs');
  const path = require('path');

  const ROOT = path.resolve(__dirname, '../../..');

  function walk(dir, out = []) {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.name === 'node_modules' || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.isDirectory()) walk(full, out);
      else if (e.name.endsWith('.js') && !full.includes('/tests/'))
        out.push(full);
    }
    return out;
  }

  it('validates in every module that stores a bundle manifest', () => {
    const writers = walk(path.join(ROOT, 'api'))
      .concat(walk(path.join(ROOT, 'packages/backend/src')))
      .filter(f => /\.storeBundleManifest\(/.test(fs.readFileSync(f, 'utf8')))
      // The storage class defines the method; it is not a publish entrypoint.
      .filter(f => !f.endsWith('bundle-storage-kv.js'));

    expect(writers.length).toBeGreaterThanOrEqual(3); // push.js, push-file.js, server.js

    const unguarded = writers.filter(
      f => !/validateBundleMetadata/.test(fs.readFileSync(f, 'utf8'))
    );
    expect(unguarded.map(f => path.relative(ROOT, f))).toEqual([]);
  });
});

/**
 * Package identity policy. The push routes previously accepted any string as a
 * `package` id or `appVersion` and did not gate the Calimero namespace, so
 * these lock in the shape rules and the reserved-prefix rule at the unit level.
 */
describe('package identity policy', () => {
  describe('isValidPackageName', () => {
    test.each([
      'com.example.app',
      'com.example.my-app',
      'network.calimero.mero-chat',
      'a.b',
    ])('accepts %s', name => {
      expect(isValidPackageName(name)).toBe(true);
    });

    test.each([
      ['no dot', 'example'],
      ['uppercase', 'Com.Example.App'],
      ['leading hyphen segment', '-com.example.app'],
      ['trailing dot', 'com.example.'],
      ['space', 'com.example app'],
      ['empty', ''],
      ['non-string', 42],
      ['underscore', 'com.example_app'],
    ])('rejects %s', (_label, name) => {
      expect(isValidPackageName(name)).toBe(false);
    });
  });

  describe('isValidPackageVersion', () => {
    test.each(['1.0.0', '2.1.3', '1.0.0-alpha', '0.0.41'])('accepts %s', v => {
      expect(isValidPackageVersion(v)).toBe(true);
    });

    // ⚠️ Non-canonical spellings must be REJECTED so a per-version tombstone
    // (which keys on the raw version string) cannot be evaded by re-publishing a
    // deleted release under a semver-equivalent alias.
    test.each([
      ['too few parts', '1.0'],
      ['not a version', 'invalid'],
      ['too many parts', '1.0.0.0'],
      ['empty', ''],
      ['non-string', 100],
      ['v-prefixed alias', 'v1.2.3'],
      ['build-metadata alias', '1.2.3+evil'],
      ['build metadata', '1.0.0+build.1'],
    ])('rejects %s', (_label, v) => {
      expect(isValidPackageVersion(v)).toBe(false);
    });
  });

  describe('reservedPackagePrefix', () => {
    test('flags com.calimero. ids', () => {
      expect(reservedPackagePrefix('com.calimero.mero-chat')).toBe(
        'com.calimero.'
      );
    });
    test('flags network.calimero. ids', () => {
      expect(reservedPackagePrefix('network.calimero.mero-chat')).toBe(
        'network.calimero.'
      );
    });
    test('leaves an unrelated id alone', () => {
      expect(reservedPackagePrefix('com.example.app')).toBeNull();
    });
    test('does not match a mere substring', () => {
      expect(reservedPackagePrefix('com.notcalimero.app')).toBeNull();
    });
    test.each([
      ['com.calimero', 'com.calimero.'],
      ['network.calimero', 'network.calimero.'],
      ['com.calimero.a.b', 'com.calimero.'],
    ])('flags the bare or nested label %s', (pkg, prefix) => {
      expect(reservedPackagePrefix(pkg)).toBe(prefix);
    });
    test.each([
      ['com.calimero-network.app', 'com.calimero-network.'],
      ['com.calimeronetwork.app', 'com.calimeronetwork.'],
      ['network.calimero-labs.app', 'network.calimero-labs.'],
      ['com.ca1imero.app', 'com.ca1imero.'],
      ['com.calimer0.app', 'com.calimer0.'],
      ['com.calirnero.app', 'com.calirnero.'],
      ['com.cal-imero.app', 'com.cal-imero.'],
      ['io.calimero.app', 'io.calimero.'],
      ['calimero.network.app', 'calimero.network.'],
      ['net.calimero', 'net.calimero.'],
    ])('flags the look-alike %s', (pkg, prefix) => {
      expect(reservedPackagePrefix(pkg)).toBe(prefix);
    });
    test.each([
      'com.calimer.app',
      'com.example.calimero',
      'com.example.calimero-network',
      'com.caliber.app',
      'org.merolabs.app',
    ])('leaves %s alone', pkg => {
      expect(reservedPackagePrefix(pkg)).toBeNull();
    });
  });

  describe('isStaffEmail', () => {
    test('accepts a @calimero.network address', () => {
      expect(isStaffEmail('fran@calimero.network')).toBe(true);
    });
    test('rejects any other domain', () => {
      expect(isStaffEmail('someone@example.com')).toBe(false);
    });
    test('rejects null/undefined', () => {
      expect(isStaffEmail(null)).toBe(false);
      expect(isStaffEmail(undefined)).toBe(false);
    });
  });
});

describe('isComputeOnly', () => {
  test('a compute component or pipelines alone are code a cluster runs, never a listed app', () => {
    expect(isComputeOnly({ compute: { path: 'compute.wasm' } })).toBe(true);
    expect(isComputeOnly({ pipelines: [{ path: 'pipelines/a.yaml' }] })).toBe(
      true
    );
    expect(
      isComputeOnly({
        wasm: { path: 'app.wasm' },
        pipelines: [{ path: 'pipelines/a.yaml' }],
      })
    ).toBe(false);
    expect(isComputeOnly({ pipelines: [] })).toBe(false);
  });
});

describe('stripReservedMetadata', () => {
  it('removes every server-owned _*-prefixed key under metadata', () => {
    const manifest = {
      package: 'com.a.one',
      appVersion: '1.0.0',
      metadata: {
        author: 'alice',
        description: 'hi',
        _adminVerified: true,
        _ownerEmail: 'alice@calimero.network',
        _somethingFuture: 'x',
      },
    };
    stripReservedMetadata(manifest);
    expect(manifest.metadata).toEqual({ author: 'alice', description: 'hi' });
  });

  it('leaves a manifest with no metadata untouched', () => {
    const manifest = { package: 'com.a.one', appVersion: '1.0.0' };
    expect(() => stripReservedMetadata(manifest)).not.toThrow();
    expect(manifest.metadata).toBeUndefined();
  });

  it('tolerates null metadata and null manifest', () => {
    const m = { metadata: null };
    expect(() => stripReservedMetadata(m)).not.toThrow();
    expect(() => stripReservedMetadata(null)).not.toThrow();
  });
});

describe('links', () => {
  test('accepts absolute http(s) links', () => {
    expect(
      linkProblems({
        frontend: 'https://app.example/',
        github: 'http://github.com/org/repo',
        docs: 'HTTPS://docs.example',
      })
    ).toEqual([]);
    expect(linkProblems(undefined)).toEqual([]);
    expect(linkProblems({ frontend: '' })).toEqual([]);
  });

  test.each([
    ['javascript:alert(document.domain)//'],
    ['JavaScript:alert(1)'],
    ['data:text/html,<script>alert(1)</script>'],
    [' https://leading-space.example'],
    ['//protocol-relative.example'],
    ['/relative/path'],
    ['https://'],
  ])('refuses %j as a link', value => {
    expect(linkProblems({ frontend: value })).toHaveLength(1);
  });

  test('refuses a non-object links block', () => {
    expect(linkProblems('https://x.example')).toHaveLength(1);
  });

  // Clients navigate a window to links.frontend, so a script URL is not
  // "missing polish" to grandfather: it blocks existing packages too.
  test('an unsafe link blocks an EXISTING package, not just a new one', () => {
    const manifest = {
      ...completeManifest(),
      links: { frontend: 'javascript:alert(1)//' },
    };
    const existing = validateBundleMetadata(manifest, { isNewPackage: false });
    expect(existing.errors).toHaveLength(1);
    const fresh = validateBundleMetadata(manifest, { isNewPackage: true });
    expect(fresh.errors).toHaveLength(1);
  });
});
