/**
 * The hybrid manifest signature `ed25519+ml-dsa-65` (`signature.hybrid`) and
 * the downgrade pin
 * (https://calimero-network.github.io/core/protocol/applications/#hybrid-publisher-signatures).
 *
 * `fixtures/hybrid-manifest-v1.json` is a copy of core's
 * `crates/bundle/tests/fixtures/hybrid-manifest-v1.json` (seed 07 x 32), which
 * core's `calimero-bundle` signed and verifies, so the registry and the signers
 * cannot drift apart on what the hybrid half signs.
 */

const crypto = require('crypto');
const canonicalize = require('canonicalize');

const VERIFIERS = {
  'packages/backend/src/lib/verify': require('../src/lib/verify'),
  'api/lib/verify': require('../../../api/lib/verify'),
};

const vector = () => require('./fixtures/hybrid-manifest-v1.json');
const copy = value => JSON.parse(JSON.stringify(value));
const flip = (text, at) => {
  const bytes = Buffer.from(text, 'base64url');
  bytes[at] ^= 1;
  return bytes.toString('base64url');
};
const stripped = manifest => {
  const m = copy(manifest);
  delete m.signature.hybrid;
  return m;
};

describe.each(Object.entries(VERIFIERS))('%s', (_name, verifier) => {
  test("core's hybrid manifest verifies, over core's v2 payload", async () => {
    const m = copy(vector());
    const signed = copy(m);
    delete signed.signature;
    const payload = crypto
      .createHash('sha256')
      .update(verifier.MANIFEST_HYBRID_SIGNING_DOMAIN)
      .update(Buffer.from(canonicalize(signed), 'utf8'))
      .digest('hex');
    expect(payload).toBe(
      'f520b3857a16643295d347b02d3544d1e91f21b6180bfd31882273d09d9cec68'
    );
    await expect(verifier.verifyManifest(m)).resolves.toBe(true);
    expect(verifier.getHybridKeyFromManifest(m)).toBe(
      m.signature.hybrid.publicKey
    );
  });

  test('a manifest without one still verifies by Ed25519 alone', async () => {
    await expect(verifier.verifyManifest(stripped(vector()))).resolves.toBe(
      true
    );
  });

  test.each([
    [
      'an ML-DSA half that does not verify',
      h => (h.signature = flip(h.signature, 64 + 100)),
      /Invalid hybrid signature/,
    ],
    [
      'an Ed25519 half that does not verify',
      h => (h.signature = flip(h.signature, 3)),
      /Invalid hybrid signature/,
    ],
    [
      'another algorithm',
      h => (h.algorithm = 'ed25519+ml-dsa-87'),
      /Unsupported hybrid signature algorithm/,
    ],
    [
      'a truncated key',
      h => (h.publicKey = h.publicKey.slice(4)),
      /Invalid hybrid public key encoding/,
    ],
    [
      "another key's Ed25519 half",
      h => (h.publicKey = flip(h.publicKey, 0)),
      /Ed25519 half is not/,
    ],
    ['no object', (_h, m) => (m.signature.hybrid = 'x'), /Malformed/],
  ])('refuses %s', async (_case, spoil, message) => {
    const m = copy(vector());
    spoil(m.signature.hybrid, m);
    await expect(verifier.verifyManifest(m)).rejects.toThrow(message);
  });

  describe('the pin', () => {
    const signer = () => vector().signature.publicKey;
    const hybridKey = () => vector().signature.hybrid.publicKey;

    test('a new package records the hybrid key it was signed with', () => {
      expect(verifier.hybridPin(null, vector())).toEqual({
        hybridKeys: { [signer()]: hybridKey() },
      });
      expect(verifier.hybridPin(null, stripped(vector()))).toEqual({
        hybridKeys: {},
      });
    });

    test('a later version by the same key without it is refused', () => {
      const { refusal } = verifier.hybridPin(vector(), stripped(vector()));
      expect(refusal.status).toBe(403);
      expect(refusal.body.error).toBe('hybrid_signature_required');
    });

    test('and with it is taken, the pin carried forward', () => {
      expect(verifier.hybridPin(vector(), vector())).toEqual({
        hybridKeys: { [signer()]: hybridKey() },
      });
    });

    test('the server stamp pins even when the stored version was edited without it', () => {
      const latest = stripped(vector());
      latest._hybridKeys = { [signer()]: hybridKey() };
      expect(
        verifier.hybridPin(latest, stripped(vector())).refusal.body.error
      ).toBe('hybrid_signature_required');
    });

    test('a key that never signed hybrid is not pinned', () => {
      const latest = stripped(vector());
      expect(verifier.hybridPin(latest, stripped(vector()))).toEqual({
        hybridKeys: {},
      });
      // Another owner key of the package is judged by its own pin only.
      const other = stripped(vector());
      other.signature.publicKey = 'iojj3XQJ8ZX9UtstPLpdcspnCb8dlBIb83SIAbQPb1w';
      expect(verifier.hybridPin(vector(), other)).toEqual({
        hybridKeys: { [signer()]: hybridKey() },
      });
    });
  });
});

test("the archive's manifest must carry the hybrid signature that was pushed", async () => {
  const { verifyBundleBinary } = require('../src/lib/bundle-integrity');
  // A tar.gz whose manifest.json is the stripped manifest, the pushed one hybrid.
  const zlib = require('zlib');
  const body = Buffer.from(JSON.stringify(stripped(vector())));
  const header = Buffer.alloc(512);
  header.write('manifest.json');
  header.write('0000644\0', 100);
  header.write('0000000\0', 108);
  header.write('0000000\0', 116);
  header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124);
  header.write('00000000000\0', 136);
  header.write('        ', 148);
  header.write('0', 156);
  header.write('ustar\0', 257);
  header.write('00', 263);
  let sum = 0;
  for (const b of header) sum += b;
  header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148);
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  const tar = Buffer.concat([header, body, pad, Buffer.alloc(1024)]);
  await expect(
    verifyBundleBinary(copy(vector()), zlib.gzipSync(tar))
  ).rejects.toThrow(/not signed with the signature that was pushed/);
});
