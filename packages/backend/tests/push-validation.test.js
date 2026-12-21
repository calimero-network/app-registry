/**
 * Push Endpoint Validation Tests
 */

// Mock the kv module
const mockKv = {
  get: jest.fn(),
  set: jest.fn(),
  setNX: jest.fn(),
  sAdd: jest.fn(),
  sMembers: jest.fn(),
  sIsMember: jest.fn().mockResolvedValue(false),
};

jest.mock('../src/lib/kv-client', () => ({
  kv: mockKv,
}));

jest.mock('../src/lib/bundle-integrity', () => ({
  ...jest.requireActual('../src/lib/bundle-integrity'),
  verifyBundleBinary: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../src/lib/blob-store', () => ({
  putBinary: jest.fn(async () => '1'),
  getBinary: jest.fn(async () => null),
  deleteBinary: jest.fn(async () => {}),
}));

// Push handler uses api/lib/verify (not backend); mock that so signature check passes
jest.mock('../../../api/lib/verify', () => ({
  hybridSignatureRefusal: jest.requireActual('../../../api/lib/verify')
    .hybridSignatureRefusal,
  verifyManifest: jest.fn().mockResolvedValue(undefined),
  getPublicKeyFromManifest: jest.fn().mockReturnValue('mock-pubkey'),
  isAllowedOwner: jest.fn().mockReturnValue(true),
  normalizeSignature: jest.fn(sig => sig || null),
}));

// Every publish needs an account; these tests are about body validation.
jest.mock('../../../api/lib/auth-helpers', () => ({
  resolveUser: jest.fn().mockResolvedValue({ email: 'dev@example.com' }),
  LOGIN_REQUIRED: { error: 'unauthorized', message: 'Login required' },
  rejectUnauthenticated: (_req, res) =>
    res.status(401).json({ error: 'unauthorized', message: 'Login required' }),
}));

// Import the handler
const pushHandler = require('../../../api/bundles/push');
const { TEST_ICON } = require('./helpers/publishable');

describe('Push Endpoint Validation', () => {
  let req;
  let res;

  beforeEach(() => {
    jest.clearAllMocks();

    req = {
      method: 'POST',
      body: null,
      headers: {},
    };

    res = {
      status: jest.fn().mockReturnThis(),
      json: jest.fn().mockReturnThis(),
      end: jest.fn().mockReturnThis(),
      setHeader: jest.fn().mockReturnThis(),
    };
  });

  describe('Request Body Validation', () => {
    test('should reject null body', async () => {
      req.body = null;
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_manifest',
          message: 'Missing body',
        })
      );
    });

    test('should reject undefined body', async () => {
      req.body = undefined;
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({
          error: 'invalid_manifest',
          message: 'Missing body',
        })
      );
    });

    test('should accept valid object body', async () => {
      req.body = {
        version: '1.0',
        package: 'com.example.test',
        appVersion: '1.0.0',
        metadata: {
          name: 'Test App',
          // Complete on purpose: this test is about body handling, but a new
          // package must satisfy the metadata policy to reach 201 at all.
          description: 'A test app used to exercise push body validation.',
          author: 'Test Author',
          category: 'developer-tools',
          icon: TEST_ICON,
        },
        wasm: { path: 'app.wasm', size: 100, hash: 'abc123' },
        _binary: '00',
        signature: {
          algorithm: 'ed25519',
          publicKey: 'dGVzdC1wdWJrZXk',
          signature: 'dGVzdC1zaWduYXR1cmU',
        },
      };

      mockKv.get.mockResolvedValue(null);
      mockKv.setNX.mockResolvedValue(true);
      mockKv.sAdd.mockResolvedValue(1);
      mockKv.sMembers.mockResolvedValue([]); // no existing versions

      await pushHandler(req, res);

      expect(res.status).toHaveBeenCalledWith(201);
      expect(mockKv.setNX).toHaveBeenCalled();
    });
  });

  describe('Authentication', () => {
    test('should reject a push with no account', async () => {
      const { resolveUser } = require('../../../api/lib/auth-helpers');
      resolveUser.mockResolvedValueOnce(null);
      req.body = { package: 'com.example.test', appVersion: '1.0.0' };
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(401);
      expect(mockKv.setNX).not.toHaveBeenCalled();
    });
  });

  describe('Links', () => {
    function bodyWithLinks(links) {
      return {
        version: '1.0',
        package: 'com.example.links',
        appVersion: '1.0.0',
        metadata: {
          name: 'Links App',
          description: 'A test app used to exercise link validation on push.',
          category: 'developer-tools',
          icon: TEST_ICON,
        },
        links,
        wasm: { path: 'app.wasm', size: 100, hash: 'abc123' },
        _binary: '00',
        signature: {
          algorithm: 'ed25519',
          publicKey: 'dGVzdC1wdWJrZXk',
          signature: 'dGVzdC1zaWduYXR1cmU',
        },
      };
    }

    beforeEach(() => {
      mockKv.get.mockResolvedValue(null);
      mockKv.setNX.mockResolvedValue(true);
      mockKv.sAdd.mockResolvedValue(1);
      mockKv.sMembers.mockResolvedValue([]);
    });

    test.each([
      ['javascript:', { github: 'javascript:alert(1)' }],
      ['data:', { docs: 'data:text/html,<b>x</b>' }],
      ['a bare string', { frontend: 'not a url' }],
    ])('rejects a %s link with 400', async (_label, links) => {
      req.body = bodyWithLinks(links);
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith(
        expect.objectContaining({ error: 'invalid_links' })
      );
      expect(mockKv.setNX).not.toHaveBeenCalled();
    });

    test('accepts http(s) links', async () => {
      req.body = bodyWithLinks({
        frontend: 'https://app.example.com',
        github: 'https://github.com/example/app',
        docs: 'http://docs.example.com',
      });
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(201);
    });
  });

  describe('Method Validation', () => {
    test('should reject non-POST methods', async () => {
      req.method = 'GET';
      await pushHandler(req, res);
      expect(res.status).toHaveBeenCalledWith(405);
    });
  });
});
