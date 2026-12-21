/**
 * Signs manifests with the scheme `meroctl app sign` uses (Ed25519 plus the
 * hybrid `ed25519+ml-dsa-65` signature the registry requires), so a test can
 * exercise the real verifier instead of mocking it. See
 * https://calimero-network.github.io/core/protocol/applications/#hybrid-publisher-signatures
 */

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const tar = require('tar');
const canonicalize = require('canonicalize');
const multibase = require('multibase');

const ed25519 = () => import('@noble/ed25519');
const mlDsa65 = async () =>
  (await import('@noble/post-quantum/ml-dsa.js')).ml_dsa65;

async function generateKeypair() {
  const ed = await ed25519();
  const secretKey = ed.utils.randomSecretKey();
  return { secretKey, publicKey: await ed.getPublicKeyAsync(secretKey) };
}

/** Domain tag cargo-mero prefixes to the canonical bytes before hashing. */
const MANIFEST_SIGNING_DOMAIN = Buffer.from('calimero.bundle.manifest.v1\0');

/** Domain tag of the hybrid signature's payload. */
const MANIFEST_HYBRID_SIGNING_DOMAIN = Buffer.from(
  'calimero.bundle.manifest.v2\0'
);

/**
 * SHA-256 of the domain tag followed by the RFC 8785 form, without `signature`
 * and `_`-prefixed keys.
 */
function signingPayload(manifest, domain = MANIFEST_SIGNING_DOMAIN) {
  const signed = Object.fromEntries(
    Object.entries(manifest).filter(
      ([key]) => key !== 'signature' && !key.startsWith('_')
    )
  );
  return crypto
    .createHash('sha256')
    .update(domain)
    .update(canonicalize(signed))
    .digest();
}

/** The did:key `signerId` cargo-mero stamps into a manifest before signing. */
function didKey(publicKey) {
  const prefixed = Buffer.concat([Buffer.from([0xed, 0x01]), publicKey]);
  return `did:key:${Buffer.from(multibase.encode('base58btc', prefixed))}`;
}

/**
 * `signature.hybrid` for `unsigned`: the Ed25519 key beside an ML-DSA-65 key
 * made from the same seed, both halves over the v2 payload.
 */
async function hybridSignature(unsigned, { secretKey, publicKey }) {
  const ed = await ed25519();
  const mlDsa = (await mlDsa65()).keygen(Uint8Array.from(secretKey));
  const payload = signingPayload(unsigned, MANIFEST_HYBRID_SIGNING_DOMAIN);
  const classic = await ed.signAsync(payload, secretKey);
  const postQuantum = (await mlDsa65()).sign(payload, mlDsa.secretKey);
  return {
    algorithm: 'ed25519+ml-dsa-65',
    publicKey: Buffer.concat([publicKey, mlDsa.publicKey]).toString(
      'base64url'
    ),
    signature: Buffer.concat([classic, postQuantum]).toString('base64url'),
  };
}

/**
 * Signs `manifest` as a current `meroctl` does; `{ hybrid: false }` leaves
 * out `signature.hybrid`, as a release signed before core 1.0.0-rc.41 is.
 */
async function signManifest(
  manifest,
  { secretKey, publicKey },
  { hybrid = true } = {}
) {
  const ed = await ed25519();
  const unsigned = { signerId: didKey(Buffer.from(publicKey)), ...manifest };
  const signature = await ed.signAsync(signingPayload(unsigned), secretKey);
  return {
    ...unsigned,
    signature: {
      algorithm: 'ed25519',
      publicKey: Buffer.from(publicKey).toString('base64url'),
      signature: Buffer.from(signature).toString('base64url'),
      ...(hybrid && {
        hybrid: await hybridSignature(unsigned, { secretKey, publicKey }),
      }),
    },
  };
}

/**
 * Signs a manifest for a fresh wasm and attaches the .mpk as `_binary`;
 * `options` as signManifest's.
 */
async function signBundle(manifest, keys, options) {
  const wasm = crypto.randomBytes(64);
  const signed = await signManifest(
    {
      ...manifest,
      wasm: {
        path: 'app.wasm',
        hash: crypto.createHash('sha256').update(wasm).digest('hex'),
        size: wasm.length,
      },
    },
    keys,
    options
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpk-helper-'));
  try {
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(signed));
    fs.writeFileSync(path.join(dir, 'app.wasm'), wasm);
    const out = path.join(dir, 'bundle.mpk');
    tar.c({ gzip: true, file: out, cwd: dir, sync: true }, [
      'manifest.json',
      'app.wasm',
    ]);
    return { ...signed, _binary: fs.readFileSync(out).toString('hex') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Signs a compute-only package (a compute component and one pipeline, no app WASM), as `signBundle` does. */
async function signComputeBundle(manifest, keys) {
  const files = {
    'compute.wasm': crypto.randomBytes(64),
    'pipelines/fanout.yaml': Buffer.from('kind: Pipeline\nname: fanout\n'),
  };
  const artifact = name => ({
    path: name,
    hash: crypto.createHash('sha256').update(files[name]).digest('hex'),
    size: files[name].length,
  });
  const signed = await signManifest(
    {
      ...manifest,
      compute: artifact('compute.wasm'),
      pipelines: [artifact('pipelines/fanout.yaml')],
    },
    keys
  );
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mpk-helper-'));
  try {
    fs.mkdirSync(path.join(dir, 'pipelines'));
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify(signed));
    for (const [name, body] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, name), body);
    }
    const out = path.join(dir, 'bundle.mpk');
    tar.c({ gzip: true, file: out, cwd: dir, sync: true }, [
      'manifest.json',
      ...Object.keys(files),
    ]);
    return { ...signed, _binary: fs.readFileSync(out).toString('hex') };
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

module.exports = {
  MANIFEST_HYBRID_SIGNING_DOMAIN,
  didKey,
  hybridSignature,
  generateKeypair,
  signManifest,
  signBundle,
  signComputeBundle,
  signingPayload,
};
