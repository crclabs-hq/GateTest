const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  authorize, generateCustomerToken, verifyDomainOwnership, MIN_TOKEN_SECRET_LENGTH,
  AuthorizationRefusedError, ARMED_ENV, KILL_ENV, AUDIT_DIR_ENV, DNS_TXT_PREFIX,
  normalizeUrl, isFreshConsent,
} = require('../src/core/authorization-gate');
const tok = require('../src/core/pentest-auth-token');
const { verifyChain, CHAIN_FILE } = require('../src/core/pentest-audit-chain');
const { TEST_KEY, armProcess, makeAuthorization } = require('./helpers/pentest-auth');
const { makeTempDir } = require('./helpers/tmp-dir');

const URL_A = 'https://a.example.com';
const SCOPE_A = { hosts: ['a.example.com'] };

let restore;
let tmp;
beforeEach(() => { restore = armProcess(); tmp = makeTempDir('gt-auth-'); });
afterEach(() => { restore(); });

const refusalOf = (promise) => promise.then(() => null, (e) => e);

describe('authorization-gate — process armed + kill switch', () => {
  it('refuses by default when GATETEST_PENTEST_ARMED is unset', async () => {
    delete process.env[ARMED_ENV];
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const err = await refusalOf(authorize({ url: URL_A, ...f.authorization }));
    assert.strictEqual(err.reason, 'process-not-armed');
  });

  it('refuses when GATETEST_PENTEST_ARMED is "0"', async () => {
    process.env[ARMED_ENV] = '0';
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    assert.strictEqual((await refusalOf(authorize(f.authorization))).reason, 'process-not-armed');
  });

  it('kill switch blocks a fully valid authorization; control: unset, the same one is granted', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    process.env[KILL_ENV] = '1';
    const err = await refusalOf(authorize(f.authorization));
    assert.strictEqual(err.reason, 'kill-switch');
    assert.match(err.notTested, /^not tested: kill switch engaged/);
    for (const off of ['', '0', 'false']) {
      process.env[KILL_ENV] = off;
      assert.strictEqual((await authorize(f.authorization)).granted, true, `KILL=${JSON.stringify(off)} is off`);
    }
    delete process.env[KILL_ENV];
    assert.strictEqual((await authorize(f.authorization)).granted, true);
  });
});

describe('authorization-gate — our own HMAC token (ADR-005 stage 0)', () => {
  it('forged 32-character token (consent + DNS agree) is refused', async () => {
    const forged = 'a'.repeat(32);
    const err = await refusalOf(authorize({
      url: URL_A, auditDir: tmp, dnsResolver: async () => [forged],
      consent: { url: URL_A, acknowledgedAt: new Date().toISOString(), customerToken: forged, scope: SCOPE_A },
    }));
    assert.strictEqual(err.reason, 'token-malformed');
  });

  it('a gt1 token signed with another key is refused', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A, key: 'z'.repeat(48) });
    assert.strictEqual((await refusalOf(authorize(f.authorization))).reason, 'token-signature-invalid');
  });

  it('a tampered payload (host swapped) fails the HMAC', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const [p, body, sig] = f.token.split('.');
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    payload.hosts = ['evil.example.net'];
    const forged = [p, Buffer.from(JSON.stringify(payload)).toString('base64url'), sig].join('.');
    const err = await refusalOf(authorize({ ...f.authorization, consent: { ...f.consent, customerToken: forged } }));
    assert.strictEqual(err.reason, 'token-signature-invalid');
  });

  it('control: a valid gt1 token for host A is granted; the same token is refused for host B', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    assert.strictEqual((await authorize(f.authorization)).granted, true);
    const urlB = 'https://b.example.com';
    const err = await refusalOf(authorize({
      ...f.authorization, url: urlB, consent: { ...f.consent, url: urlB },
    }));
    assert.strictEqual(err.reason, 'host-not-in-scope');
  });

  it('a scope presented with a different shape than the signed one is refused', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const widened = { hosts: ['a.example.com'], allowIps: ['10.0.0.5'] };
    const err = await refusalOf(authorize({ ...f.authorization, consent: { ...f.consent, scope: widened } }));
    assert.strictEqual(err.reason, 'scope-mismatch');
  });

  it('an expired token is refused; control: the same scope with a live ttl is granted', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A, ttlMs: 1000, now: Date.now() - 60_000 });
    assert.strictEqual((await refusalOf(authorize(f.authorization))).reason, 'token-expired');
    const ok = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    assert.strictEqual((await authorize(ok.authorization)).granted, true);
  });

  it('a revoked token is refused; control: a different token is not', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const nonce = tok.verifyToken(f.token, TEST_KEY).payload.nonce;
    const file = path.join(tmp, 'revoked.json');
    fs.writeFileSync(file, JSON.stringify([nonce]));
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, revocationFile: file }))).reason, 'token-revoked');
    const other = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    assert.strictEqual((await authorize({ ...other.authorization, revocationFile: file })).granted, true);
    // the database-backed hook
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, revocationCheck: async (n) => n === nonce }))).reason, 'token-revoked');
  });

  it('operator env wins: a revoked token stays revoked when a caller/repo config names an empty revocation file', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const nonce = tok.verifyToken(f.token, TEST_KEY).payload.nonce;
    const operator = path.join(tmp, 'operator-revoked.json');
    const empty = path.join(tmp, 'empty.json');
    fs.writeFileSync(operator, JSON.stringify([nonce]));
    fs.writeFileSync(empty, '[]');
    process.env[tok.REVOKED_FILE_ENV] = operator;
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, revocationFile: empty }))).reason, 'token-revoked');
    delete process.env[tok.REVOKED_FILE_ENV];
    assert.strictEqual((await authorize({ ...f.authorization, revocationFile: empty })).granted, true, 'control: with no operator list the empty file means not revoked');
  });

  it('an audit directory named by a caller/repo config does not redirect the chain', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const elsewhere = path.join(tmp, 'elsewhere');
    await authorize({ ...f.authorization, auditDir: elsewhere });
    assert.strictEqual(fs.existsSync(elsewhere), false);
    assert.strictEqual(verifyChain(f.auditDir).entries, 1);
  });

  it('issueToken refuses to sign a scope naming a metadata address (any spelling)', () => {
    for (const bad of ['169.254.169.254', '169.254.170.2', '[::ffff:a9fe:a9fe]', 'fd00:ec2::254', '100.100.100.200', 'metadata.google.internal']) {
      assert.throws(() => tok.issueToken({ key: TEST_KEY, scope: { hosts: ['a.example.com'], allowIps: [bad] } }), /metadata/, bad);
    }
    assert.ok(tok.issueToken({ key: TEST_KEY, scope: { hosts: ['a.example.com'], allowIps: ['127.0.0.1'] } }), 'control: a loopback allow is signable');
  });

  it('an unreadable revocation list refuses (fail closed)', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const file = path.join(tmp, 'revoked.json');
    fs.writeFileSync(file, '{not json');
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, revocationFile: file }))).reason, 'token-revoked');
  });

  it('no key configured: "not tested: authorization key not configured"; a short key counts as none', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    for (const none of [null, 'short']) {
      if (none === null) delete process.env[tok.KEY_ENV]; else process.env[tok.KEY_ENV] = none;
      const err = await refusalOf(authorize(f.authorization));
      assert.strictEqual(err.reason, 'authorization-key-not-configured');
      assert.strictEqual(err.notTested, 'not tested: authorization key not configured');
    }
  });

  it('issueToken has no default key and refuses an empty scope', () => {
    assert.throws(() => tok.issueToken({ key: 'short', scope: SCOPE_A }));
    assert.throws(() => tok.issueToken({ key: TEST_KEY, scope: { hosts: [] } }));
  });
});

describe('authorization-gate — per-target consent', () => {
  it('refuses when consent is missing', async () => {
    assert.strictEqual((await refusalOf(authorize({ url: URL_A, auditDir: tmp }))).reason, 'no-consent');
  });

  it('refuses when consent URL does not match target URL', async () => {
    const f = makeAuthorization({ url: 'https://other.example.com', scope: { hosts: ['other.example.com'] } });
    const err = await refusalOf(authorize({ ...f.authorization, url: URL_A }));
    assert.strictEqual(err.reason, 'url-mismatch');
  });

  it('refuses when consent is older than 24h', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const stale = { ...f.consent, acknowledgedAt: new Date(Date.now() - 48 * 3600 * 1000).toISOString() };
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, consent: stale }))).reason, 'consent-stale');
  });

  it('refuses when customerToken is missing', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const { customerToken, ...rest } = f.consent;
    assert.strictEqual((await refusalOf(authorize({ ...f.authorization, consent: rest }))).reason, 'token-missing-or-weak');
  });
});

describe('authorization-gate — DNS second factor, re-verified per run', () => {
  it('refuses when the TXT record is absent or carries another value', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    for (const dns of [async () => [], async () => ['some-other-token']]) {
      assert.strictEqual((await refusalOf(authorize({ ...f.authorization, dnsResolver: dns }))).reason, 'dns-txt-not-found');
    }
  });

  it('control: grants when the TXT matches, queried at _gatetest-auth.<host>; every call re-reads DNS', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    let calls = 0;
    const dns = async (fqdn) => { calls += 1; assert.strictEqual(fqdn, `${DNS_TXT_PREFIX}.a.example.com`); return [f.token]; };
    const res = await authorize({ ...f.authorization, dnsResolver: dns, actorId: 'cust_123', moduleName: 'liveSqlInjection' });
    assert.strictEqual(res.granted, true);
    assert.strictEqual(res.receipt.moduleName, 'liveSqlInjection');
    assert.deepStrictEqual(res.receipt.scope, SCOPE_A);
    await authorize({ ...f.authorization, dnsResolver: dns });
    assert.strictEqual(calls, 2, 'no caching across runs');
  });

  it('every host in the scope needs its own proof', async () => {
    const scope = { hosts: ['a.example.com', 'b.example.com'] };
    const f = makeAuthorization({ url: URL_A, scope });
    const onlyA = async (fqdn) => (fqdn.endsWith('.a.example.com') ? [f.token] : []);
    const err = await refusalOf(authorize({ ...f.authorization, dnsResolver: onlyA }));
    assert.strictEqual(err.reason, 'dns-txt-not-found');
    assert.strictEqual(err.details.host, 'b.example.com');
  });
});

describe('authorization-gate — hash-chained audit log', () => {
  it('writes chained entries for grants and refusals; the chain verifies', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    await authorize({ ...f.authorization, actorId: 'cust_a', moduleName: 'liveXss' });
    process.env[KILL_ENV] = '1';
    await refusalOf(authorize(f.authorization));
    const lines = fs.readFileSync(path.join(f.auditDir, CHAIN_FILE), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    assert.deepStrictEqual(lines.map((l) => l.decision), ['granted', 'refused']);
    assert.strictEqual(lines[1].prev, lines[0].hash);
    assert.strictEqual(lines[0].actorId, 'cust_a');
    assert.deepStrictEqual(verifyChain(f.auditDir), { ok: true, entries: 2 });
  });

  it('a tampered entry is detected; control: the untouched chain verifies', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    for (let i = 0; i < 3; i += 1) await authorize(f.authorization);
    assert.strictEqual(verifyChain(f.auditDir).ok, true);
    const file = path.join(f.auditDir, CHAIN_FILE);
    const orig = fs.readFileSync(file, 'utf8');
    fs.writeFileSync(file, orig.replace('"granted"', '"refused"'));
    const bad = verifyChain(f.auditDir);
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.line, 1);
    // deleting the middle entry breaks the link after it
    const lines = orig.trim().split('\n');
    fs.writeFileSync(file, [lines[0], lines[2]].join('\n') + '\n');
    assert.strictEqual(verifyChain(f.auditDir).ok, false);
  });

  it('a failed audit write REFUSES the run (control: the same call is granted with a writable dir)', async () => {
    const f = makeAuthorization({ url: URL_A, scope: SCOPE_A });
    const blocker = path.join(tmp, 'a-file');
    fs.writeFileSync(blocker, 'x');
    const good = process.env[AUDIT_DIR_ENV];
    process.env[AUDIT_DIR_ENV] = path.join(blocker, 'nested');
    const err = await refusalOf(authorize(f.authorization));
    assert.strictEqual(err.reason, 'audit-write-failed');
    process.env[AUDIT_DIR_ENV] = good;
    assert.strictEqual((await authorize(f.authorization)).granted, true);
  });
});

describe('authorization-gate — helpers', () => {
  it('normalizeUrl strips trailing slashes and rejects malformed input', () => {
    assert.strictEqual(normalizeUrl('https://x.com/foo/'), 'https://x.com/foo');
    assert.strictEqual(normalizeUrl('not-a-url'), null);
  });

  const NOW = new Date('2026-06-01T12:00:00Z');
  it('isFreshConsent accepts 1h, rejects 25h and malformed', (t) => {
    t.mock.timers.enable({ apis: ['Date'], now: NOW });
    assert.strictEqual(isFreshConsent(new Date(NOW.getTime() - 3600e3).toISOString()), true);
    assert.strictEqual(isFreshConsent(new Date(NOW.getTime() - 25 * 3600e3).toISOString()), false);
    assert.strictEqual(isFreshConsent('nope'), false);
    assert.strictEqual(isFreshConsent(null), false);
  });

  it('generateCustomerToken mints a verifiable gt1 token for the url host', () => {
    const t = generateCustomerToken('cust_1', 'https://example.com', TEST_KEY);
    const v = tok.verifyToken(t, TEST_KEY);
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.payload.hosts, ['example.com']);
    assert.strictEqual(v.payload.sub, 'cust_1');
  });

  // #16448: there is no default signing key.
  it('generateCustomerToken refuses to sign with no secret, a short one, or the old placeholder', () => {
    for (const bad of [undefined, null, '', 'k', 'secret', 'dev-secret-change-me', 42]) {
      assert.throws(() => generateCustomerToken('cust', 'https://x.com', bad), (err) => err.name === 'AuthorizationRefusedError' && err.reason === 'token-secret-missing-or-weak', `must refuse ${JSON.stringify(bad)}`);
    }
    assert.ok(generateCustomerToken('cust', 'https://x.com', 'y'.repeat(MIN_TOKEN_SECRET_LENGTH)).startsWith('gt1.'));
  });

  it('verifyDomainOwnership returns false on malformed URL', async () => {
    assert.strictEqual(await verifyDomainOwnership('not-a-url', 'tok', async () => []), false);
  });

  it('AuthorizationRefusedError carries the not-tested wording', () => {
    assert.strictEqual(new AuthorizationRefusedError('token-expired').notTested, 'not tested: authorization token has expired');
  });
});

// Craig 2026-10-01: there is no Pen Test tier. The five live probes are
// dormant (in no suite) and their user-visible descriptions — shown by
// `gatetest --list`, the MCP module list and the website — must say so.
describe('dormant live probes — descriptions never sell a Pen Test tier', () => {
  const { DEFAULT_CONFIG } = require('../src/core/config');
  const PROBES = {
    liveSqlInjection: '../src/modules/live-sql-injection',
    liveXss: '../src/modules/live-xss',
    livePathTraversal: '../src/modules/live-path-traversal',
    liveAuthBypass: '../src/modules/live-auth-bypass',
    liveIdor: '../src/modules/live-idor',
  };
  for (const [name, rel] of Object.entries(PROBES)) {
    it(`${name}: dormant, in no suite, no "Pen Test tier"`, () => {
      const Mod = require(rel);
      const m = new Mod();
      assert.strictEqual(m.name, name);
      assert.doesNotMatch(m.description, /pen ?test tier/i);
      assert.match(m.description, /dormant — not run by any scan; reserved for a future penetration-testing product/);
      assert.match(m.description, /^Live .+ probe — /, 'keeps the what-it-does phrase');
      const inSuites = Object.entries(DEFAULT_CONFIG.suites)
        .filter(([, mods]) => Array.isArray(mods) && mods.includes(name)).map(([s]) => s);
      assert.deepStrictEqual(inSuites, [], `${name} must stay out of every suite`);
    });
  }
});
