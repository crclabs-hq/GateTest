'use strict';

// GT-F.296 / KI 237: presented-credential verification in authBypass is callee-aware.
// Non-verifying callees (decode, parse, extract, get, read, split, trim, slice) NEVER
// verify a credential even when passed a second argument containing a credential word
// or key name. 2-arg presence/options-only calls (`verifyToken(h, authOptions)`) fire;
// real verifying callees with an expected key/secret (`verify(h, key)`, `jwt.verify`,
// `crypto.timingSafeEqual`, `validateApiKey(h, expectedKey)`) stay quiet.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');
const {
  splitIdentWords,
  isNonVerifyingCallee,
  isVerifyingCallee,
  isExpectedCredentialArg,
} = require('../src/core/auth-bypass-text');

async function findings(content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f296-authbypass-'));
  try {
    const full = path.join(root, 'src/routes.js');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const checks = [];
    await new AuthBypass().run(
      { addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } },
      { projectRoot: root },
    );
    return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c)));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const dump = (f) => f.map((x) => JSON.stringify(x)).join('|');

const guardRoute = (guardBody) => [
  'function mount(app, key, pubKey, cert, expected, jwks, expectedKey, expectedHash, tokenScheme, secretScheme, authOptions, tokenOptions, authHeader, secretHeader, tokenPrefix, authConfig, config, bufA, bufB) {',
  '  const guard = (req, res, next) => {',
  ...guardBody,
  '  };',
  "  app.post('/api/items/update', guard, (req, res) => { db.save(req.body); res.json({ ok: true }); });",
  '}',
  'module.exports = { mount };',
].join('\n');

const inlineRoute = (handlerBody) => [
  'function mount(app, key, pubKey, cert, expected, jwks, expectedKey, expectedHash, tokenScheme, secretScheme, authOptions, tokenOptions, authHeader, secretHeader, tokenPrefix, authConfig, config, bufA, bufB) {',
  "  app.post('/api/items/update', async (req, res) => {",
  ...handlerBody,
  '    db.save(req.body);',
  '    res.json({ ok: true });',
  '  });',
  '}',
  'module.exports = { mount };',
].join('\n');

describe('GT-F.296 (KI 237): callee-aware presented-credential verification — POSITIVE (must fire)', () => {
  const NON_VERIFYING_CASES = [
    ['decode(h, tokenScheme)', 'const a = decode(req.headers.authorization, tokenScheme);'],
    ['decodeToken(h, tokenScheme)', 'const a = decodeToken(req.headers.authorization, tokenScheme);'],
    ['decodeToken(h, key) — decode never verifies even with key', 'const a = decodeToken(req.headers.authorization, key);'],
    ['decodeJwt(h, key)', 'const a = decodeJwt(req.headers.authorization, key);'],
    ['jwt.decode(h, authOptions)', 'const a = jwt.decode(req.headers.authorization, authOptions);'],
    ['jwt.decode(h, process.env.JWT_SECRET) — jwt.decode never verifies', 'const a = jwt.decode(req.headers.authorization, process.env.JWT_SECRET);'],
    ['parse(h, authOptions)', 'const a = parse(req.headers.authorization, authOptions);'],
    ['parseToken(h, secretScheme)', 'const a = parseToken(req.headers.authorization, secretScheme);'],
    ['parseToken(h, key) — parse never verifies even with key', 'const a = parseToken(req.headers.authorization, key);'],
    ['parseAuth(h, authOptions)', 'const a = parseAuth(req.headers.authorization, authOptions);'],
    ['extract(h, authHeader)', 'const a = extract(req.headers.authorization, authHeader);'],
    ['extractToken(h, authHeader)', 'const a = extractToken(req.headers.authorization, authHeader);'],
    ['extractToken(h, key) — extract never verifies even with key', 'const a = extractToken(req.headers.authorization, key);'],
    ['extractBearer(h, secretHeader)', 'const a = extractBearer(req.headers.authorization, secretHeader);'],
    ['getBearer(h, tokenPrefix)', 'const a = getBearer(req.headers.authorization, tokenPrefix);'],
    ['readToken(h, authConfig)', 'const a = readToken(req.headers.authorization, authConfig);'],
    ['split(h, tokenScheme)', 'const a = split(req.headers.authorization, tokenScheme);'],
    ['trim(h, tokenPrefix)', 'const a = trim(req.headers.authorization, tokenPrefix);'],
    ['slice(h, tokenPrefix)', 'const a = slice(req.headers.authorization, tokenPrefix);'],
    ['case-insensitive DECODE_TOKEN(h, key)', 'const a = DECODE_TOKEN(req.headers.authorization, key);'],
    ['case-insensitive ParseAuth(h, key)', 'const a = ParseAuth(req.headers.authorization, key);'],
    ['case-insensitive JWT.Decode(h, key)', 'const a = JWT.Decode(req.headers.authorization, key);'],
  ];

  for (const [label, callLine] of NON_VERIFYING_CASES) {
    it(`FIRES (guard): ${label}`, async () => {
      const f = await findings(guardRoute([`    ${callLine}`, '    if (!a) return res.status(401).end();', '    next();']));
      assert.equal(f.length, 1, dump(f));
    });

    it(`FIRES (inline): ${label}`, async () => {
      const f = await findings(inlineRoute([`    ${callLine}`, '    if (!a) return res.status(401).end();']));
      assert.equal(f.length, 1, dump(f));
    });
  }

  const PRESENCE_ONLY_2ARG = [
    ['verifyToken(h, authOptions)', ['    const a = verifyToken(req.headers.authorization, authOptions);', '    if (!a) return res.status(401).end();']],
    ['const h = hdr; verifyToken(h, authOptions)', ['    const h = req.headers.authorization;', '    const a = verifyToken(h, authOptions);', '    if (!a) return res.status(401).end();']],
    ['verify(h, authOptions)', ['    const a = verify(req.headers.authorization, authOptions);', '    if (!a) return res.status(401).end();']],
    ['verifyToken(h, tokenScheme)', ['    const a = verifyToken(req.headers.authorization, tokenScheme);', '    if (!a) return res.status(401).end();']],
    ['verifyToken(h, "Bearer")', ["    const a = verifyToken(req.headers.authorization, 'Bearer');", '    if (!a) return res.status(401).end();']],
    ['verifyToken(h, { strict: false })', ['    const a = verifyToken(req.headers.authorization, { strict: false });', '    if (!a) return res.status(401).end();']],
    ['validateToken(h, tokenOptions)', ['    const a = validateToken(req.headers.authorization, tokenOptions);', '    if (!a) return res.status(401).end();']],
    ['jwt.verify(h, authOptions)', ['    const a = jwt.verify(req.headers.authorization, authOptions);', '    if (!a) return res.status(401).end();']],
    ['verify(h, h) self-comparison via local alias', ['    const h = req.headers.authorization;', '    const a = verify(h, h);', '    if (!a) return res.status(401).end();']],
    ['header presence-only check', ['    const h = req.headers.authorization;', '    if (!h) return res.status(401).end();']],
    ['direct if (!decode(h, tokenScheme))', ['    if (!decode(req.headers.authorization, tokenScheme)) return res.status(401).end();']],
    ['direct if (!verify(h, authOptions))', ['    if (!verify(req.headers.authorization, authOptions)) return res.status(401).end();']],
  ];

  for (const [label, lines] of PRESENCE_ONLY_2ARG) {
    it(`FIRES (guard, 2-arg presence-only): ${label}`, async () => {
      const f = await findings(guardRoute([...lines, '    next();']));
      assert.equal(f.length, 1, dump(f));
    });

    it(`FIRES (inline, 2-arg presence-only): ${label}`, async () => {
      const f = await findings(inlineRoute(lines));
      assert.equal(f.length, 1, dump(f));
    });
  }

  it('FIRES: token extracted via replace then passed to jwt.decode(token, authOptions)', async () => {
    const f = await findings(guardRoute([
      "    const token = (req.headers.authorization || '').replace(/^Bearer\\s+/i, '');",
      '    const payload = jwt.decode(token, authOptions);',
      '    if (!payload) return res.status(401).end();',
      '    next();',
    ]));
    assert.equal(f.length, 1, dump(f));
  });
});

describe('GT-F.296 (KI 237): callee-aware presented-credential verification — NEGATIVE (must stay quiet)', () => {
  const VERIFYING_CASES = [
    ['verify(h, key)', ['    const a = verify(req.headers.authorization, key);', '    if (!a) return res.status(401).end();']],
    ['const h = hdr; verify(h, key)', ['    const h = req.headers.authorization;', '    const a = verify(h, key);', '    if (!a) return res.status(401).end();']],
    ['rejecting precondition then verify(h, key)', ['    const h = req.headers.authorization;', '    if (!h) return res.status(401).end();', '    const a = verify(h, key);', '    if (!a) return res.status(401).end();']],
    ['direct if (!verify(h, key))', ['    if (!verify(req.headers.authorization, key)) return res.status(401).end();']],
    ['verify(h, pubKey)', ['    const a = verify(req.headers.authorization, pubKey);', '    if (!a) return res.status(401).end();']],
    ['verify(h, cert)', ['    const a = verify(req.headers.authorization, cert);', '    if (!a) return res.status(401).end();']],
    ['verify(h, expected)', ['    const a = verify(req.headers.authorization, expected);', '    if (!a) return res.status(401).end();']],
    ['verify(h, jwks)', ['    const a = verify(req.headers.authorization, jwks);', '    if (!a) return res.status(401).end();']],
    ['verify(h, config.secret)', ['    const a = verify(req.headers.authorization, config.secret);', '    if (!a) return res.status(401).end();']],
    ['jwt.verify(token, process.env.JWT_SECRET)', [
      "    const token = (req.headers.authorization || '').replace(/^Bearer\\s+/i, '');",
      '    const payload = jwt.verify(token, process.env.JWT_SECRET);',
      '    if (!payload) return res.status(401).end();',
    ]],
    ['jwt.verify(h, key, authOptions)', ['    const payload = jwt.verify(req.headers.authorization, key, authOptions);', '    if (!payload) return res.status(401).end();']],
    ['verifyToken(h, key)', ['    const a = verifyToken(req.headers.authorization, key);', '    if (!a) return res.status(401).end();']],
    ['verifyToken(h, { secretKey: process.env.CLERK_SECRET_KEY })', [
      '    const a = verifyToken(req.headers.authorization, { secretKey: process.env.CLERK_SECRET_KEY });',
      '    if (!a) return res.status(401).end();',
    ]],
    ['crypto.timingSafeEqual(bufA, bufB)', ['    const ok = crypto.timingSafeEqual(bufA, bufB);', '    if (!ok) return res.status(401).end();']],
    ['validateApiKey(header, expectedKey)', ['    const ok = validateApiKey(req.headers.authorization, expectedKey);', '    if (!ok) return res.status(401).end();']],
    ['tallrigAuth(h, key)', ['    const a = tallrigAuth(req.headers.authorization, key);', '    if (!a.ok) return res.status(401).end();']],
    ['compareSync(h, expectedHash)', ['    const ok = compareSync(req.headers.authorization, expectedHash);', '    if (!ok) return res.status(401).end();']],
    ['DB-backed authenticateLicenseKey(sql, headerKey)', [
      "    const presented = (req.headers.authorization || '').replace(/^Bearer\\s+/i, '');",
      '    const out = await authenticateLicenseKey(sql, presented);',
      '    if (!out.ok) return res.status(401).end();',
    ]],
  ];

  for (const [label, lines] of VERIFYING_CASES) {
    it(`QUIET (guard): ${label}`, async () => {
      const f = await findings(guardRoute([...lines, '    next();']));
      assert.equal(f.length, 0, dump(f));
    });

    it(`QUIET (inline): ${label}`, async () => {
      const f = await findings(inlineRoute(lines));
      assert.equal(f.length, 0, dump(f));
    });
  }
});

describe('GT-F.296: callee & expected-arg helper unit checks (word-segment, linear time)', () => {
  it('splits camelCase, snake_case and acronyms cleanly', () => {
    assert.deepEqual(splitIdentWords('decodeToken'), ['decode', 'token']);
    assert.deepEqual(splitIdentWords('JWT_SECRET'), ['jwt', 'secret']);
    assert.deepEqual(splitIdentWords('validateApiKey'), ['validate', 'api', 'key']);
    assert.deepEqual(splitIdentWords('parseHTTPHeader'), ['parse', 'http', 'header']);
  });

  it('classifies non-verifying vs verifying callees without substring traps', () => {
    for (const c of ['decode', 'decodeToken', 'jwt.decode', 'parse', 'parseAuth', 'extractToken', 'getBearer', 'readToken', 'split', 'trim', 'slice']) {
      assert.equal(isNonVerifyingCallee(c), true, c);
      assert.equal(isVerifyingCallee(c), false, c);
    }
    for (const c of ['verify', 'jwt.verify', 'verifyToken', 'validate', 'validateApiKey', 'checkToken', 'authenticate', 'crypto.timingSafeEqual', 'compare', 'compareSync']) {
      assert.equal(isNonVerifyingCallee(c), false, c);
      assert.equal(isVerifyingCallee(c), true, c);
    }
  });

  it('distinguishes expected secret/key arguments from options/scheme/header-name args', () => {
    for (const arg of ['key', 'pubKey', 'cert', 'jwks', 'expected', 'expectedKey', 'process.env.JWT_SECRET', 'config.secret', '{ secretKey: env.KEY }', 'Buffer.from(secret)']) {
      assert.equal(isExpectedCredentialArg(arg), true, arg);
    }
    for (const arg of ['authOptions', 'tokenScheme', 'secretHeader', 'authHeader', 'bearerPrefix', 'authConfig', "'Bearer'", '{ strict: false }', '{ secretKey: null }', 'req.ip', 'getAuthOptions()']) {
      assert.equal(isExpectedCredentialArg(arg), false, arg);
    }
  });
});
