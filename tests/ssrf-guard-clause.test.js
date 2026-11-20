const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SSRFModule = require('../src/modules/ssrf');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

async function scanKeep(files) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ssrf-gc-'));
  try {
    for (const [rel, body] of Object.entries(files)) fs.writeFileSync(path.join(tmp, rel), body);
    const result = { checks: [], addCheck(n, p, d = {}) { this.checks.push({ name: n, passed: p, ...d }); } };
    await new SSRFModule().run(result, { projectRoot: tmp });
    return result.checks.filter((c) => c.passed === false);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
const fires = async (src) => {
  const f = await scanKeep({ 'a.js': src });
  assert.ok(f.some((c) => c.kind === 'tainted-url'), 'expected ssrf:tainted-url, got ' + JSON.stringify(f.map((c) => c.name)));
};
const quiet = async (src) => {
  const f = await scanKeep({ 'a.js': src });
  assert.deepStrictEqual(f.map((c) => c.name), []);
};

describe('ssrf — taint survives control-flow blocks', () => {
  it('FIRES: guard clause between source and sink', () => fires(
    'async function h(req, res) {\n  const url = req.query.url;\n  if (!url) { return res.sendStatus(400); }\n  const r = await fetch(url);\n}\n'));
  it('FIRES: baseline without the guard', () => fires(
    'async function h(req, res) {\n  const url = req.query.url;\n  const r = await fetch(url);\n}\n'));
  for (const [name, mid] of [
    ['for', 'for (const x of [1]) {\n    log(x);\n  }'],
    ['while', 'while (n--) {\n    log(n);\n  }'],
    ['switch', 'switch (mode) {\n    case 1: break;\n  }'],
    ['try/catch', 'try {\n    log(1);\n  } catch (e) {\n    log(e);\n  }'],
  ]) {
    it(`FIRES: ${name} between source and sink`, () => fires(
      `async function h(req, res) {\n  const url = req.query.url;\n  ${mid}\n  await fetch(url);\n}\n`));
  }
  it('FIRES: nested callback inside the handler does not wipe taint', () => fires(
    'app.get("/x", async (req, res) => {\n  const url = req.query.url;\n  items.forEach((i) => {\n    log(i);\n  });\n  await fetch(url);\n});\n'));
  it('FIRES: class method handler', () => fires(
    'class C {\n  async handle(req, res) {\n    const url = req.body.target;\n    if (!url) {\n      return;\n    }\n    await fetch(url);\n  }\n}\n'));
  it('QUIET: same name in the NEXT top-level function', () => quiet(
    'async function a(req) {\n  const url = req.query.url;\n  log(url);\n}\nasync function b() {\n  const url = "https://api.example.com";\n  await fetch(url);\n}\n'));
  it('QUIET: unrelated same-named local declared in a nested function', () => quiet(
    'async function a(req) {\n  const url = req.query.url;\n  log(url);\n  const go = async () => {\n    const url = CONFIG_URL;\n    await fetch(url);\n  };\n}\n'));
  it('QUIET: URL validated through validateUrl', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  if (!url) { return; }\n  validateUrl(url);\n  await fetch(url);\n}\n'));
  it('QUIET: constant URL', () => quiet(
    'async function h(req) {\n  if (!req) { return; }\n  await fetch("https://api.example.com/x");\n}\n'));
});

describe('ssrf — validation must concern the sink variable', () => {
  it('FIRES: allowlist check on another value does not clear the finding', () => fires(
    'async function h(req, other) {\n  const url = req.query.url;\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(url);\n}\n'));
  it('FIRES: inline taint with validation of something else', () => fires(
    'async function h(req, other) {\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(req.body.url);\n}\n'));
  it('QUIET: allowlist on the URL object derived from the variable', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  const u = new URL(url);\n  if (!allowedHosts.includes(u.hostname)) return;\n  await fetch(url);\n}\n'));
  it('QUIET: hostname check on new URL(sameVar)', () => quiet(
    'async function h(req) {\n  const url = req.query.url;\n  if (new URL(url).hostname !== "api.example.com") return;\n  await fetch(url);\n}\n'));
  it('FIRES: suspicious-named variable, allowlist on something else', async () => {
    const f = await scanKeep({ 'a.js': 'async function h(cfg, other) {\n  if (allowedHosts.includes(other.hostname)) { log(1); }\n  await fetch(webhookUrl);\n}\n' });
    assert.ok(f.some((c) => c.kind === 'unvalidated-url-var'));
  });
  it('QUIET: suspicious-named variable validated on itself', () => quiet(
    'async function h(cfg) {\n  if (!allowedHosts.includes(new URL(webhookUrl).hostname)) return;\n  await fetch(webhookUrl);\n}\n'));
  it('QUIET: the variable goes through a guard(...) call before the fetch', () => quiet(
    'async function h(req, res) {\n  let url = String(req.body.url).trim();\n  if (!url) { return res.sendStatus(400); }\n  const g = await guard(url);\n  await fetch(url);\n}\n'));
  it('FIRES: a guard(...) call on a different value does not clear the finding', () => fires(
    'async function h(req, res, other) {\n  let url = String(req.body.url).trim();\n  if (!url) { return res.sendStatus(400); }\n  const g = await guard(other);\n  await fetch(url);\n}\n'));
});

const body = (lines) => 'function h(req) {\n  const url = req.query.url;\n' + lines.map((l) => '  ' + l + '\n').join('') + '  await fetch(url);\n}\n';

describe('ssrf — validation by call is a closed vocabulary of segments', () => {
  for (const call of ['guard(url)', 'assertPublic(url)', 'ssrfGuard.check(url)', 'this.guard.check(url)', 'await urlGuard(url)', 'validateUrl(url)', 'ensureSafeUrl(url)', 'verifyHost(url)']) {
    it(`QUIET: ${call}`, () => quiet(body([call + ';'])));
  }
  for (const call of ['skipGuard(url)', 'disableGuard(url)', 'safeguard(url)', 'guardless(url)', 'noCheck(url)', 'bypassValidation(url)', 'logger.info(url)']) {
    it(`FIRES: ${call}`, () => fires(body([call + ';'])));
  }
  it('QUIET: validation call split across lines', () => quiet(body(['validateUrl(', '  url', ');'])));
  it('FIRES: validation call on a different variable', () => fires(body(['validateUrl(other);'])));
});

describe('ssrf — derived-value validation needs a test that exits', () => {
  it('QUIET: host from new URL(url).hostname, membership test, throw', () => quiet(body(['const host = new URL(url).hostname;', 'if (!ALLOWED.has(host)) throw new Error("x");'])));
  it('QUIET: host compared, return', () => quiet(body(['const host = new URL(url).hostname;', 'if (host !== "a.example") return;'])));
  it('QUIET: derived through one intermediate', () => quiet(body(['const u = new URL(url);', 'const host = u.hostname;', 'if (!SAFE_LIST.includes(host)) { return res.status(400).end(); }'])));
  it('QUIET: positive gate with the sink inside the block', () => quiet('function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  if (ALLOWED.has(host)) {\n    await fetch(url);\n  }\n}\n'));
  it('FIRES: membership test whose block does not exit', () => fires(body(['const host = new URL(url).hostname;', 'if (!ALLOWED.has(host)) log("x");'])));
  it('FIRES: derived value comes from a different variable', () => fires(body(['const host = new URL(other).hostname;', 'if (!ALLOWED.has(host)) throw new Error("x");'])));
  it('FIRES: allow-list BUILT from the tainted value', () => fires(body(['const allowedHosts = [url];'])));
  it('FIRES: comparison with an empty block', () => fires(body(['if (url.hostname === undefined) {}'])));
  it('FIRES: null check is not host validation', () => fires(body(['if (url == null) return;'])));
});

describe('ssrf — parameters shadow outer taint', () => {
  const cases = {
    'nested function parameter': 'function a(req) {\n  const url = req.query.url;\n  function inner(url) {\n    fetch(url);\n  }\n}\n',
    'later top-level parameter after a module-level taint': 'const url = req.query.url;\nfunction b(url) {\n  fetch(url);\n}\n',
    'destructured parameter': 'function a(req) {\n  const url = req.query.url;\n  const go = ({ url }) => {\n    fetch(url);\n  };\n}\n',
    'defaulted parameter': 'function a(req) {\n  const url = req.query.url;\n  const go = (url = "x") => {\n    fetch(url);\n  };\n}\n',
    'arrow parameter without parentheses': 'function a(req) {\n  const url = req.query.url;\n  const go = url => {\n    fetch(url);\n  };\n}\n',
    'arrow parameter with parentheses': 'function a(req) {\n  const url = req.query.url;\n  [1].map((url) => {\n    fetch(url);\n  });\n}\n',
  };
  for (const [name, src] of Object.entries(cases)) it(`QUIET: ${name}`, () => quiet(src));
  it('FIRES: callback that does not redeclare it still sees the handler taint', () => fires(
    'function a(req) {\n  const url = req.query.url;\n  [1].map((x) => {\n    fetch(url);\n  });\n}\n'));
});

describe('ssrf — scope controls (each fails under a named mutation)', () => {
  // Fails if `if (...) {` is treated as a function scope again (taint declared in the block is dropped at its `}`).
  it('FIRES: var declared tainted inside an if block, sunk after it', () => fires(
    'function h(req) {\n  var url;\n  if (req.query.go) {\n    var url = req.query.url;\n  }\n  await fetch(url);\n}\n'));
  // Fails if the scope is not popped at `}`: a sibling that uses an UNDECLARED free `url`.
  it('QUIET: sibling function using a free url after a function whose local url was tainted', () => quiet(
    'function a(req) {\n  const url = req.query.url;\n  log(url);\n}\nfunction b() {\n  await fetch(url);\n}\n'));
});

describe('ssrf — cost grows linearly with line length', () => {
  // Count mode, not a clock: measured unloaded and under 10 busy loops, _scanFile on this input is linear
  // (x2.0-2.5 per doubling to 128k units), but a wall-clock ratio at 4000 -> 32000 (5 ms -> 40 ms) still
  // read x25.7 on a loaded runner (CI #2035). The steps are the scope machinery's own work per file:
  // events applied plus the scope-stack cells each lookup walks. Nothing can disturb a count.
  const unit = 'function f(a){if(a){return {x:1}}}';
  const countSteps = (Cls, makeSrc) => (n) => {
    const mod = new Cls();
    let steps = 0;
    const apply = mod._applyEvents.bind(mod);
    const fnScopes = mod._fnScopes.bind(mod);
    mod._applyEvents = (stack, events, line) => { steps += events.length; return apply(stack, events, line); };
    mod._fnScopes = (stack) => { steps += stack.length; return fnScopes(stack); };
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ssrf-perf-'));
    try {
      const file = path.join(tmp, 'm.js');
      fs.writeFileSync(file, makeSrc(n));
      mod._scanFile(file, tmp, { addCheck() {} });
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
    return steps;
  };
  it('one long line of balanced braces', async () => {
    await assertNotSuperlinear(assert, 'ssrf _scanFile one-line input', null, { sizes: [4000, 32000], count: countSteps(SSRFModule, (n) => unit.repeat(n)) });
  });
  it('CONTROL: the counter sees a scan that re-walks the scope stack per event (x8 input -> ~x64 steps)', async () => {
    class Rewalk extends SSRFModule {
      _applyEvents(stack, events, line) { for (const ev of events) { this._fnScopes(stack); super._applyEvents(stack, [ev], line); } }
    }
    await assert.rejects(
      assertNotSuperlinear(assert, 'rewalk', null, { sizes: [500, 4000], count: countSteps(Rewalk, (n) => 'function f(a){'.repeat(n)) }),
      /super-linear growth/,
    );
  });
});

describe('ssrf — a generic verb on an unrelated noun is not validation (each FIRED on main)', () => {
  const calls = [
    'healthCheck(url);', 'checkCache(url);', 'spellCheck(url);', 'check(url);', 'require(url);', 'allow(url);', 'block(url);',
    'safeParse(url);', 'isSafe(url);', 'assert.ok(url);', 'assert(url);', 'console.assert(isAllowed(url));', 'logger.check(url);',
    'verifyCaptcha(url);', 'ensureDir(url);', 'sanitizeHtml(url);', 'validateEmail(url);', 'const ok = isSafe(url);',
    'rateLimiter.allow(url);', 'cache.verify(url);', 'requireAuth(url);', 'allowCors(url);', 'isPublicRoute(url);',
    'trustedProxy(url);', 'checkRate(req.ip, url);', 'url.split(",").forEach(() => check(url));',
    'const ok = isValidUrl(url);', 'if (isValidUrl(url)) { log("ok"); }', 'if (isAllowedHost(url)) { return; }',
  ];
  for (const c of calls) it(`FIRES: ${c}`, () => fires(body([c])));
  it('FIRES: inline source, healthCheck then fetch', () => fires('function h(req) {\n  healthCheck(req.query.url);\n  await fetch(req.query.url);\n}\n'));
});

describe('ssrf — validators that really stop the sink stay quiet', () => {
  const calls = [
    'validateUrl(url);', 'assertSafeUrl(url);', 'assertPublic(url);', 'guard(url);', 'await guard(url);', 'ssrfGuard.check(url);',
    'await this.guard.check(url);', 'urlGuard(url);', 'if (!isValidUrl(url)) throw new Error("x");', 'validateUrl(\n url\n);',
    'validateUrl({ url });', 'url = sanitizeUrl(url);', 'const ok = isValidUrl(url);\n  if (!ok) return;',
  ];
  for (const c of calls) it(`QUIET: ${c.replace(/\n\s*/g, ' ')}`, () => quiet(body([c])));
  it('QUIET: if (!isAllowedHost(host)) return, host derived', () => quiet(body(['const host = new URL(url).hostname;', 'if (!isAllowedHost(host)) return res.status(400).end();'])));
  it('QUIET: gate on the sink line', () => quiet('function h(req) {\n  const url = req.query.url;\n  isAllowedHost(url) && await fetch(url);\n}\n'));
});

describe('ssrf — only the allowed path may reach the sink', () => {
  const d = (t) => body(['const host = new URL(url).hostname;', t]);
  it('FIRES: denylist, equality then return', () => fires(d('if (host === "localhost") return;')));
  it('FIRES: denylist, set membership then throw', () => fires(d('if (BLOCKED.has(host)) throw new Error("x");')));
  it('FIRES: scheme-only test', () => fires(body(['const u = new URL(url);', 'if (u.protocol !== "https:") throw new Error("x");'])));
  it('FIRES: protocol assigned then compared', () => fires(body(['const proto = new URL(url).protocol;', 'if (proto !== "https:") return;'])));
  it('FIRES: typeof check', () => fires(body(['if (typeof url !== "string") return;'])));
  it('FIRES: allow-list assembled from the tainted value', () => fires(d('const allowedHosts = [url];\n  if (!allowedHosts.includes(host)) throw new Error("x");')));
  it('QUIET: host !== literal then return', () => quiet(d('if (host !== "a.example") return;')));
  it('QUIET: !ALLOWED.has(host) then throw', () => quiet(d('if (!ALLOWED.has(host)) throw new Error("x");')));
  it('QUIET: ALLOWED.has(host) block holds the sink', () => quiet('function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  if (ALLOWED.has(host)) {\n    await fetch(url);\n  }\n}\n'));
  it('QUIET: !host.endsWith(".example.com") then return', () => quiet(d('if (!host.endsWith(".example.com")) return;')));
});

describe('ssrf — same-line scopes', () => {
  it('QUIET: destructured parameter on a one-line arrow', () => quiet('function a(req) {\n  const url = req.query.url;\n  const g = ({ url }) => { fetch(url); };\n}\n'));
});

describe('ssrf — an exit only counts in the sink\'s own scope chain', () => {
  const cb = (inner) => `function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  ${inner}\n  await fetch(url);\n}\n`;
  it('FIRES: return inside a forEach callback', () => fires(cb('list.forEach((x) => { if (host !== "a") { return; } });')));
  it('FIRES: brace-less return inside a callback', () => fires(cb('list.forEach((x) => { if (host !== "a") return; });')));
  it('FIRES: return inside a setTimeout callback', () => fires(cb('setTimeout(() => { if (host !== "a") return; }, 1);')));
  it('FIRES: denylist-polarity allow-list test, return inside a callback', () => fires(cb('list.forEach((x) => { if (!ALLOWLIST.has(host)) return; });')));
  it('FIRES: throw inside a callback', () => fires(cb('list.map((x) => { if (host !== "a") throw 1; return x; });')));
  it('FIRES: boolean-call gate that exits inside a callback', () => fires(cb('list.forEach((x) => { if (!isAllowedHost(host)) { return; } });')));
  it('FIRES: exit nested two blocks deep inside a callback', () => fires(cb('if (x) { list.forEach(function (y) { if (host !== "a") return; }); }')));
  it('QUIET: the same exit in the sink\'s own function', () => quiet(cb('if (host !== "a") { return; }')));
  it('QUIET: exit inside a try block of the sink\'s function', () => quiet(cb('try { if (!ALLOWLIST.has(host)) { throw new Error("x"); } } catch (e) { return; }')));
  it('QUIET: sink inside the callback, exit in the enclosing function', () => quiet('function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  if (host !== "a") { return; }\n  list.forEach(() => { fetch(url); });\n}\n'));
});

describe('ssrf — a method on a guard-named object must itself validate', () => {
  for (const c of ['urlGuard.record(url);', 'guard.log(url);', 'guard.add(url);', 'guard.stats(url);', 'ssrfGuard.metrics(url);', 'await hostGuard.audit(url);', 'urlGuard.enabled(url);']) {
    it(`FIRES: ${c}`, () => fires(body([c])));
  }
  for (const c of ['ssrfGuard.check(url);', 'this.guard.check(url);', 'await urlGuard.assert(url);', 'egressGuard.enforce(url);', 'urlGuard.validate(url);']) {
    it(`QUIET: ${c}`, () => quiet(body([c])));
  }
});

describe('ssrf — the else of a polarity test', () => {
  const e = (cond, thenB, elseB) => `function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  if (${cond}) { ${thenB} } else { ${elseB} }\n}\n`;
  it('QUIET: sink in the else of a not-allowed test', () => quiet(e('host !== "a"', 'log(1);', 'await fetch(url);')));
  it('QUIET: sink in the else of a negated membership test', () => quiet(e('!ALLOWED.has(host)', 'log(1);', 'await fetch(url);')));
  it('FIRES: sink in the else of an is-allowed test', () => fires(e('host === "a"', 'log(1);', 'await fetch(url);')));
  it('FIRES: sink in the else of a positive membership test', () => fires(e('ALLOWED.has(host)', 'log(1);', 'await fetch(url);')));
  it('FIRES: sink in the else of a test on an unrelated value', () => fires(e('other !== "a"', 'log(1);', 'await fetch(url);')));
});

describe('ssrf — a throw swallowed by a catch does not stop the sink', () => {
  const t = (inner) => `function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  ${inner}\n  await fetch(url);\n}\n`;
  it('FIRES: polarity throw in try, catch logs and falls through', () => fires(t('try {\n    if (host !== "a") throw 1;\n  } catch (e) { log(e); }')));
  it('FIRES: one-line try/catch with an empty catch', () => fires('function h(req){const url=req.query.url;const host=new URL(url).hostname;try{if(host!=="a"){throw 1}}catch(e){}fetch(url)}'));
  it('FIRES: validateUrl in a try whose catch only logs', () => fires(t('try { validateUrl(url); } catch (e) { log(e); }')));
  it('FIRES: boolean-call gate throwing inside a swallowing try', () => fires(t('try {\n    if (!isAllowedHost(host)) throw new Error("x");\n  } catch (e) { console.error(e); }')));
  it('QUIET: try/finally with no catch', () => quiet(t('try {\n    if (host !== "a") throw 1;\n  } finally { log(1); }')));
  it('QUIET: catch that itself returns', () => quiet(t('try {\n    if (host !== "a") throw 1;\n  } catch (e) { return; }')));
  it('QUIET: catch that rethrows', () => quiet(t('try {\n    validateUrl(url);\n  } catch (e) { throw e; }')));
  it('QUIET: a return inside the try is not caught', () => quiet(t('try {\n    if (host !== "a") return;\n  } catch (e) { log(e); }')));
  it('QUIET: the sink is inside the same try after the validation', () => quiet('function h(req) {\n  const url = req.query.url;\n  try {\n    validateUrl(url);\n    await fetch(url);\n  } catch (e) { log(e); }\n}\n'));
});

describe('ssrf — "this block exits" means the sink\'s own function, wherever a block is judged', () => {
  const t = (inner) => `function h(req) {\n  const url = req.query.url;\n  const host = new URL(url).hostname;\n  ${inner}\n  await fetch(url);\n}\n`;
  it('FIRES: catch whose only return is inside a nested callback', () => fires(t('try { if (host !== "a") throw 1; } catch (e) { list.forEach(() => { return; }); }')));
  it('FIRES: catch whose only throw is inside a setTimeout callback', () => fires(t('try { if (host !== "a") throw 1; } catch (e) { setTimeout(() => { throw e; }); }')));
  it('FIRES: exit block of a boolean gate whose only return is in a callback', () => fires(t('if (!isValidUrl(url)) { cb(() => { return; }); }')));
  it('FIRES: exit block of a polarity gate whose only return is in a callback', () => fires(t('if (host !== "a") { cb(() => { return; }); }')));
  it('QUIET: catch that returns in its own scope', () => quiet(t('try { if (host !== "a") throw 1; } catch (e) { list.forEach(() => { log(e); }); return; }')));
  it('QUIET: exit block with a callback and then its own return', () => quiet(t('if (!isValidUrl(url)) { cb(() => { log(1); }); return; }')));
});

describe('ssrf — CRLF source (declaration split across lines) behaves as LF', () => {
  const crlf = (src) => src.replace(/\n/g, '\r\n');
  const d = (g) => `function h(req) {\n  const url = req.query.url;\n  const host = new URL(\n    url).hostname;\n  ${g}\n  await fetch(url);\n}\n`;
  it('FIRES: derived host, no validation, CRLF', () => fires(crlf(d('log(1);'))));
  it('QUIET: derived host validated by polarity throw, CRLF', () => quiet(crlf(d('if (host !== "a") throw 1;'))));
});
