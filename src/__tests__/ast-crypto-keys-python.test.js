import { describe, expect, test } from 'bun:test';
import { analyzePythonCryptoKeys } from '../core/ast-crypto-keys-python.js';

describe('analyzePythonCryptoKeys', () => {
  describe('fast path and non-crypto inputs', () => {
    test('returns empty findings for empty or unrelated Python code', () => {
      expect(analyzePythonCryptoKeys('')).toEqual({ ok: true, findings: [] });
      expect(
        analyzePythonCryptoKeys('def add(a, b):\n    return a + b\n'),
      ).toEqual({ ok: true, findings: [] });
    });

    test('ignores sink names inside comments, string literals, and def/class declarations', () => {
      const source = [
        '# AES.new(b"0123456789abcdef", AES.MODE_GCM)',
        'doc = "jwt.encode(payload, \'secret\')"',
        'def Fernet(key):',
        '    return key',
        'class Fernet(object):',
        '    pass',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({ ok: true, findings: [] });
    });
  });

  describe('direct literal sinks and safe dynamic controls', () => {
    test('flags hardcoded literal keys across all five supported sinks (positional args)', () => {
      const source = [
        'cipher = AES.new(b"0123456789abcdef", AES.MODE_GCM)',
        'mac = hmac.new(b"hardcoded-hmac-key", b"msg", hashlib.sha256)',
        'tok = jwt.encode({"sub": "u1"}, "jwt-signing-secret", algorithm="HS256")',
        'claims = jwt.decode(tok, "jwt-verify-secret", algorithms=["HS256"])',
        'f = Fernet(b"ZmVybmV0LWtleS0xMjM0NTY3ODkwMTIzNDU2Nzg5MDEyMzQ=")',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 1 },
          { id: 'hardcoded-crypto-key', sink: 'hmac.new', jwt: false, line: 2 },
          { id: 'hardcoded-crypto-key', sink: 'jwt.encode', jwt: true, line: 3 },
          { id: 'hardcoded-crypto-key', sink: 'jwt.decode', jwt: true, line: 4 },
          { id: 'hardcoded-crypto-key', sink: 'Fernet', jwt: false, line: 5 },
        ],
      });
    });

    test('flags hardcoded keys passed via keyword argument regardless of argument order', () => {
      const source = [
        'AES.new(mode=AES.MODE_GCM, key=b"0123456789abcdef")',
        'hmac.new(msg=data, key=b"secret-hmac", digestmod=hashlib.sha256)',
        'jwt.encode(algorithm="HS256", key="kw-secret", payload={"sub": 1})',
        'jwt.decode(algorithms=["HS256"], key="kw-verify", jwt=token)',
        'Fernet(key=b"hardcoded-fernet-key")',
      ].join('\n');

      const result = analyzePythonCryptoKeys(source);
      expect(result.ok).toBe(true);
      expect(result.findings).toEqual([
        { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 1 },
        { id: 'hardcoded-crypto-key', sink: 'hmac.new', jwt: false, line: 2 },
        { id: 'hardcoded-crypto-key', sink: 'jwt.encode', jwt: true, line: 3 },
        { id: 'hardcoded-crypto-key', sink: 'jwt.decode', jwt: true, line: 4 },
        { id: 'hardcoded-crypto-key', sink: 'Fernet', jwt: false, line: 5 },
      ]);
    });

    test('stays quiet for dynamic keys, empty literals, and f-strings', () => {
      const source = [
        'AES.new(os.environ["AES_KEY"].encode(), AES.MODE_GCM)',
        'hmac.new(os.getenv("HMAC_KEY"), payload, hashlib.sha256)',
        'jwt.encode(payload, load_secret_from_vault(), algorithm="HS256")',
        'jwt.decode(token, config.jwt_secret, algorithms=["HS256"])',
        'Fernet(secrets.token_bytes(32))',
        'AES.new(b"", AES.MODE_GCM)',
        'jwt.encode(payload, "", algorithm="HS256")',
        'AES.new(f"prefix-{dynamic_part}", AES.MODE_GCM)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({ ok: true, findings: [] });
    });
  });

  describe('literal concatenations, text methods, and byte decoders', () => {
    test('flags adjacent string literal concatenation and string text methods', () => {
      const source = [
        'AES.new(b"01234567" b"89abcdef", AES.MODE_GCM)',
        'hmac.new("hardcoded".encode("utf-8"), data, hashlib.sha256)',
        'jwt.encode(payload, b"hardcoded".decode(), algorithm="HS256")',
        'jwt.decode(token, "  hardcoded  ".strip(), algorithms=["HS256"])',
      ].join('\n');

      const result = analyzePythonCryptoKeys(source);
      expect(result.findings.map((f) => [f.sink, f.line])).toEqual([
        ['AES.new', 1],
        ['hmac.new', 2],
        ['jwt.encode', 3],
        ['jwt.decode', 4],
      ]);
    });

    test('flags decoder calls wrapping literals or literal variables (including nested decoders)', () => {
      const source = [
        'RAW_HEX = "00112233445566778899aabbccddeeff"',
        'AES.new(bytes.fromhex(RAW_HEX), AES.MODE_GCM)',
        'AES.new(base64.b64decode("c2VjcmV0"), AES.MODE_GCM)',
        'Fernet(base64.urlsafe_b64decode(bytes("c2VjcmV0", "utf-8")))',
        'hmac.new(binascii.unhexlify("deadbeef"), msg, hashlib.sha256)',
        'hmac.new(binascii.a2b_hex("deadbeef"), msg, hashlib.sha256)',
        'hmac.new(binascii.a2b_base64("c2VjcmV0"), msg, hashlib.sha256)',
        'AES.new(bytearray(b"0123456789abcdef"), AES.MODE_GCM)',
      ].join('\n');

      const result = analyzePythonCryptoKeys(source);
      expect(result.findings).toHaveLength(7);
      expect(result.findings.map((f) => f.line)).toEqual([2, 3, 4, 5, 6, 7, 8]);
    });

    test('stays quiet when decoders wrap dynamic values or non-decoder functions wrap literals', () => {
      const source = [
        'AES.new(base64.b64decode(os.environ["B64_KEY"]), AES.MODE_GCM)',
        'AES.new(bytes.fromhex(get_hex_key()), AES.MODE_GCM)',
        'hmac.new(derive_key(b"salt"), msg, hashlib.sha256)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({ ok: true, findings: [] });
    });
  });

  describe('public verification material and documented HMAC salt exemptions', () => {
    test('suppresses public PEM keys, certificates, and OpenSSH public keys in jwt.decode', () => {
      const source = [
        'PEM_PUB = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----"',
        'jwt.decode(tok, PEM_PUB, algorithms=["RS256"])',
        'jwt.decode(tok, "-----BEGIN RSA PUBLIC KEY-----\nMIIBCgKCAQEA\n-----END RSA PUBLIC KEY-----", algorithms=["RS256"])',
        'jwt.decode(tok, "-----BEGIN EC PUBLIC KEY-----\nMFkwEwYHKoZIzj0\n-----END EC PUBLIC KEY-----", algorithms=["ES256"])',
        'jwt.decode(tok, "-----BEGIN CERTIFICATE-----\nMIIDXTCCAkWgAwIB\n-----END CERTIFICATE-----", algorithms=["RS256"])',
        'jwt.decode(tok, "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIMockKey", algorithms=["EdDSA"])',
        'jwt.decode(tok, "ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABAQMock", algorithms=["RS256"])',
        'jwt.decode(tok, "ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTY=", algorithms=["ES256"])',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({ ok: true, findings: [] });
    });

    test('still flags private keys in jwt.decode and public keys misused in jwt.encode', () => {
      const source = [
        'PEM_PUB = "-----BEGIN PUBLIC KEY-----\nMIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8A\n-----END PUBLIC KEY-----"',
        'jwt.decode(tok, "-----BEGIN PRIVATE KEY-----\nMIIEvQIBADANBgkqhkiG9w0B\n-----END PRIVATE KEY-----", algorithms=["RS256"])',
        'jwt.encode({"sub": "1"}, PEM_PUB, algorithm="HS256")',
        'jwt.encode({"sub": "1"}, "-----BEGIN PUBLIC KEY-----\nMIIBIjAN\n-----END PUBLIC KEY-----", algorithm="HS256")',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'jwt.decode', jwt: true, line: 2 },
          { id: 'hardcoded-crypto-key', sink: 'jwt.encode', jwt: true, line: 3 },
          { id: 'hardcoded-crypto-key', sink: 'jwt.encode', jwt: true, line: 4 },
        ],
      });
    });

    test('exempts WebAppData KDF salt only for hmac.new, not other sinks or salts', () => {
      const source = [
        'hmac.new(b"WebAppData", bot_token, hashlib.sha256)',
        'hmac.new("WebAppData".encode("utf-8"), bot_token, hashlib.sha256)',
        'hmac.new(b"OtherSalt", bot_token, hashlib.sha256)',
        'AES.new(b"WebAppData", AES.MODE_ECB)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'hmac.new', jwt: false, line: 3 },
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 4 },
        ],
      });
    });
  });

  describe('lexical scoping, bindings, and shadowing', () => {
    test('tracks module-level bindings, type-annotated bindings, and chained aliases', () => {
      const source = [
        'BASE: bytes = b"0123456789abcdef"',
        'ALIAS = BASE',
        'def encrypt(data):',
        '    return AES.new(ALIAS, AES.MODE_GCM)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 4 },
        ],
      });
    });

    test('respects reassignment order between literal and dynamic values', () => {
      const source = [
        'KEY = b"hardcoded-fallback"',
        'KEY = os.environ["KEY"]',
        'AES.new(KEY, AES.MODE_GCM)',
        'KEY = b"reassigned-literal"',
        'AES.new(KEY, AES.MODE_GCM)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 5 },
        ],
      });
    });

    test('shadows outer literals via def and async def parameters without leaking out of scope', () => {
      const source = [
        'SECRET = "hardcoded-secret"',
        'def sign_safe(payload, SECRET: str):',
        '    return jwt.encode(payload, SECRET, algorithm="HS256")',
        'async def verify_safe(token, SECRET):',
        '    return jwt.decode(token, SECRET, algorithms=["HS256"])',
        'def local_shadow(payload):',
        '    SECRET = os.getenv("SECRET")',
        '    return jwt.encode(payload, SECRET, algorithm="HS256")',
        'def local_only():',
        '    LOCAL_KEY = b"only-inside"',
        'AES.new(LOCAL_KEY, AES.MODE_GCM)',
        'jwt.encode({"sub": "1"}, SECRET, algorithm="HS256")',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'jwt.encode', jwt: true, line: 12 },
        ],
      });
    });

    test('treats class body bindings as invisible to methods while preserving module visibility', () => {
      const source = [
        'MOD_KEY = b"module-hardcoded"',
        'class CryptoBox:',
        '    CLASS_KEY = b"class-hardcoded"',
        '    CLASS_CIPHER = AES.new(CLASS_KEY, AES.MODE_GCM)',
        '    def use_class_key(self):',
        '        return AES.new(CLASS_KEY, AES.MODE_GCM)',
        '    def use_module_key(self):',
        '        return AES.new(MOD_KEY, AES.MODE_GCM)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 4 },
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 8 },
        ],
      });
    });

    test('clears outer literal binding on for, with, except, import, tuple unpack, and augmented assignment', () => {
      const source = [
        'K1 = b"lit1"',
        'for K1 in load_keys():',
        '    AES.new(K1, AES.MODE_GCM)',
        'K2 = b"lit2"',
        'with open("key.bin", "rb") as K2:',
        '    AES.new(K2, AES.MODE_GCM)',
        'K3 = b"lit3"',
        'from secrets_mod import K3',
        'AES.new(K3, AES.MODE_GCM)',
        'K4 = b"lit4"',
        'K4 += os.urandom(16)',
        'AES.new(K4, AES.MODE_GCM)',
        'K5, K6 = b"a", b"b"',
        'AES.new(K5, AES.MODE_GCM)',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({ ok: true, findings: [] });
    });
  });

  describe('multiline calls and multiple sinks per line', () => {
    test('reports accurate 1-based line numbers for multiline calls and multiple sinks on one line', () => {
      const source = [
        'cipher = AES.new(',
        '    b"0123456789abcdef",',
        '    AES.MODE_GCM,',
        ')',
        'pair = (Fernet(b"k1"), hmac.new(b"k2", b"msg", hashlib.sha256))',
      ].join('\n');

      expect(analyzePythonCryptoKeys(source)).toEqual({
        ok: true,
        findings: [
          { id: 'hardcoded-crypto-key', sink: 'AES.new', jwt: false, line: 1 },
          { id: 'hardcoded-crypto-key', sink: 'Fernet', jwt: false, line: 5 },
          { id: 'hardcoded-crypto-key', sink: 'hmac.new', jwt: false, line: 5 },
        ],
      });
    });
  });
});
