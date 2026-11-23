'use strict';

/**
 * GT-D.9 — the website grade (website/app/lib/site-grade.js, site-grade-probe.js).
 *
 * Control pairs (Doctrine #3): every rule that lowers a grade sits beside the
 * clean input that must not, and every "not checked" sits beside the same
 * input with the measurement present. The evidence tests run the REAL
 * webHeaders / cookieSecurity / accessibility modules on live-page fixtures, so
 * a module changing its check names or its audited-in-full summary fails here
 * instead of silently turning a category into "not checked".
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const tlsLib = require('node:tls');

const grade = require('../website/app/lib/site-grade');
const { probeTls } = require('../website/app/lib/site-grade-probe');
const health = require('../website/app/lib/health-score');
const WebHeadersModule = require('../src/modules/web-headers');
const CookieSecurityModule = require('../src/modules/cookie-security');
const AccessibilityModule = require('../src/modules/accessibility');
const { TestResult } = require('../src/core/runner');
const { makeTempDir } = require('./helpers/tmp-dir');

const GOOD = { checked: true, findings: [] };
const missing = (id, severity = 'warning') => ({ id, severity, count: 1, label: id });

// ── the rubric ───────────────────────────────────────────────────────────────

describe('gradeSite: the rubric', () => {
  it('control: every category checked and clean is an A, 100 in each', () => {
    const g = grade.gradeSite({ headers: GOOD, tls: GOOD, a11y: GOOD, perf: GOOD });
    assert.equal(g.grade, 'A');
    assert.equal(g.score, 100);
    for (const c of grade.CATEGORIES) assert.deepEqual([g.categories[c].checked, g.categories[c].score, g.categories[c].grade], [true, 100, 'A']);
    assert.deepEqual(g.notChecked, []);
    assert.equal(g.withheldReason, null);
  });

  it('missing HSTS, CSP and framing protection: the category falls and the grade falls with it', () => {
    const g = grade.gradeSite({
      headers: { checked: true, findings: [missing('web-headers:live-missing-hsts'), missing('web-headers:live-missing-csp'), missing('web-headers:live-missing-frame-options')] },
      tls: GOOD, a11y: GOOD, perf: GOOD,
    });
    assert.equal(g.categories.headers.score, 55);
    assert.equal(g.categories.headers.grade, 'D');
    assert.ok(g.score < 90 && g.grade !== 'A', `got ${g.grade} ${g.score}`);
    assert.equal(g.grade, 'C', 'one category at D holds a clean site to 15 points above it');
    assert.deepEqual(g.ceilings, ['weakest-category']);
  });

  it('control pair: HSTS alone missing costs one warning; adding CSP costs more', () => {
    const one = grade.gradeSite({ headers: { checked: true, findings: [missing('hsts')] }, tls: GOOD, a11y: GOOD, perf: GOOD });
    const two = grade.gradeSite({ headers: { checked: true, findings: [missing('hsts'), missing('csp')] }, tls: GOOD, a11y: GOOD, perf: GOOD });
    assert.equal(one.categories.headers.score, 85);
    assert.equal(two.categories.headers.score, 70);
    assert.ok(two.score < one.score && one.score < 100);
  });

  it('accessibility errors lower the grade; the same page without them does not', () => {
    const bad = grade.gradeSite({
      headers: GOOD, tls: GOOD, perf: GOOD,
      a11y: { checked: true, findings: [{ id: 'a11y:img-alt', severity: 'error', count: 12, label: 'Image missing alt attribute' }] },
    });
    assert.ok(bad.categories.a11y.score < 60, `12 images without alt scored ${bad.categories.a11y.score}`);
    assert.ok(bad.score < 100 && bad.grade !== 'A');
    const clean = grade.gradeSite({ headers: GOOD, tls: GOOD, perf: GOOD, a11y: GOOD });
    assert.equal(clean.grade, 'A');
  });

  it('a finding repeated across many pages costs more, but sub-linearly (the Health Score multiplier)', () => {
    const at = (count) => grade.scoreCategory([{ id: 'a11y:img-alt', severity: 'error', count }]).score;
    assert.ok(at(1) > at(10) && at(10) >= at(100));
    assert.equal(100 - at(1), grade.SEVERITY_POINTS.error);
    assert.equal(100 - at(100), Math.round(grade.SEVERITY_POINTS.error * health.instanceMultiplier(100)), 'the Health Score multiplier, not a second one');
    assert.ok(at(100) >= 100 - grade.SEVERITY_POINTS.error * health.INSTANCE_MULTIPLIER_CAP - 1, 'capped, not 100x');
  });

  it('a critical finding (untrusted certificate, plain http) takes its category to 0 and the grade to F', () => {
    const g = grade.gradeSite({ headers: GOOD, a11y: GOOD, perf: GOOD, tls: { checked: true, findings: [missing('tls:untrusted-certificate', 'critical')] } });
    assert.equal(g.categories.tls.score, 0);
    assert.equal(g.categories.tls.grade, 'F');
    assert.equal(g.grade, 'F', 'every other category perfect, and the weakest still holds the grade at 15');
  });

  it('info findings cost a little and are capped: a site cannot lose a letter on notes alone', () => {
    const infos = Array.from({ length: 10 }, (_, i) => ({ id: `note-${i}`, severity: 'info' }));
    assert.equal(grade.scoreCategory(infos).score, 100 - grade.INFO_POINTS_CAP);
    assert.equal(grade.scoreCategory([{ id: 'x', severity: 'info' }]).score, 97);
  });

  it('letters come from the Health Score\'s scoreToGrade: one definition (Doctrine #4)', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/lib/site-grade.js'), 'utf8');
    assert.match(src, /require\('\.\/health-score'\)/);
    assert.doesNotMatch(src, /score\s*>=\s*90/, 'the A/B/C/D/F bands must not be re-typed here');
    for (const s of [100, 90, 89, 75, 74, 60, 59, 40, 39, 0]) {
      assert.equal(grade.scoreCategory(s === 100 ? [] : [{ id: 'x', severity: 'critical' }]).grade, health.scoreToGrade(s === 100 ? 100 : 0));
    }
  });

  it('is deterministic: the same evidence is the same grade', () => {
    const e = { headers: { checked: true, findings: [missing('a'), missing('b', 'error')] }, tls: GOOD, a11y: GOOD, perf: GOOD };
    assert.deepEqual(grade.gradeSite(e), grade.gradeSite(JSON.parse(JSON.stringify(e))));
  });
});

// ── the not-checked rule ─────────────────────────────────────────────────────

describe('gradeSite: the not-checked rule (Doctrine #1)', () => {
  const miss = (reason) => ({ checked: false, reason });

  it('TLS not checked: the grade is withheld, however good everything else is', () => {
    const g = grade.gradeSite({ headers: GOOD, a11y: GOOD, perf: GOOD, tls: miss('the TLS handshake did not complete (ECONNREFUSED)') });
    assert.equal(g.grade, null);
    assert.equal(g.score, null);
    assert.equal(g.checkedCount, 3);
    assert.deepEqual(g.notChecked, [{ category: 'tls', reason: 'the TLS handshake did not complete (ECONNREFUSED)' }]);
    assert.match(g.withheldReason, /TLS must be checked/);
    assert.match(g.summary, /^Not graded: 3 of 4 categories checked/);
    assert.equal(g.categories.tls.score, null, 'a category that was not checked has no score, not 0 and not 100');
  });

  it('control: the same site with TLS measured is graded', () => {
    const g = grade.gradeSite({ headers: GOOD, a11y: GOOD, perf: GOOD, tls: GOOD });
    assert.equal(g.grade, 'A');
  });

  it('security headers not checked: withheld', () => {
    const g = grade.gradeSite({ headers: miss('the page answered HTTP 403'), tls: GOOD, a11y: GOOD, perf: GOOD });
    assert.equal(g.grade, null);
    assert.match(g.withheldReason, /Security headers must be checked/);
  });

  it('two categories not checked (3 of 4 is the floor): withheld even with headers and TLS', () => {
    const g = grade.gradeSite({ headers: GOOD, tls: GOOD, a11y: miss('SPA shell'), perf: miss('no timing') });
    assert.equal(g.grade, null);
    assert.equal(g.checkedCount, 2);
    assert.match(g.withheldReason, /at least 3 of 4/);
  });

  it('nothing supplied, or garbage supplied: withheld, never an A', () => {
    for (const input of [undefined, null, {}, 'x', { headers: { checked: 'yes' } }, { headers: GOOD }]) {
      const g = grade.gradeSite(input);
      assert.equal(g.grade, null, JSON.stringify(input));
      assert.equal(g.score, null);
    }
  });

  it('never an A on missing data: one category not checked caps a perfect site at B, and says which', () => {
    const g = grade.gradeSite({ headers: GOOD, tls: GOOD, perf: GOOD, a11y: miss('client-rendered SPA shell') });
    assert.equal(g.grade, 'B');
    assert.equal(g.score, grade.UNCHECKED_SCORE_CEILING);
    assert.deepEqual(g.ceilings, ['category-not-checked']);
    assert.deepEqual(g.notChecked.map((n) => n.category), ['a11y']);
    assert.match(g.summary, /Graded on 3 of 4 categories; the rest were not checked/);
    assert.match(g.summary, /Accessibility not checked/, 'the category label, not a lower-cased id');
  });

  it('the rule is carried by constants a test can pin', () => {
    assert.deepEqual([...grade.REQUIRED_CATEGORIES], ['headers', 'tls']);
    assert.equal(grade.MIN_CATEGORIES_CHECKED, 3);
    assert.equal(grade.CATEGORIES.length, 4);
    assert.equal(Object.values(grade.CATEGORY_WEIGHTS).reduce((a, b) => a + b, 0), 100);
  });
});

// ── the evidence: real modules, live-page fixtures ──────────────────────────

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}
async function run(Mod, name, livePage) {
  const result = makeResult();
  await new Mod().run(result, { targetUrl: 'https://site.example', livePage });
  return { module: name, checks: result.checks };
}
const HARDENED = new Headers({
  'content-security-policy': "default-src 'self'; script-src 'self'; frame-ancestors 'none'",
  'strict-transport-security': 'max-age=31536000; includeSubDomains',
  'x-content-type-options': 'nosniff',
  'content-type': 'text/html; charset=utf-8',
  'content-encoding': 'br',
});
const BARE = new Headers({ 'content-type': 'text/html; charset=utf-8' });
const ARTICLE = '<p>Paragraph of real content for the page.</p>'.repeat(8);
const PAGE_OK = `<!doctype html><html lang="en"><head><title>Site</title></head><body><header><nav><a href="/">Home</a></nav></header><main><h1>Welcome</h1>${ARTICLE}<img src="/a.png" alt="A"></main><footer>f</footer></body></html>`;
const PAGE_BAD = `<!doctype html><html><head><title>Site</title></head><body><div><h3>Hi</h3>${ARTICLE}${'<img src="/a.png">'.repeat(6)}<input type="text" name="q"></div></body></html>`;
const page = (headers, html, extra = {}) => ({ url: 'https://site.example/', status: 200, headers, html, isJson: false, timing: { ttfbMs: 120, totalMs: 180 }, ...extra });
const TLS_OK = { status: 'ok', protocol: 'TLSv1.3', authorized: true, authorizationError: null, daysToExpiry: 60 };

async function scan(livePage, tls = TLS_OK, targetUrl = 'https://site.example') {
  const results = livePage ? [
    await run(WebHeadersModule, 'webHeaders', livePage),
    await run(CookieSecurityModule, 'cookieSecurity', livePage),
    await run(AccessibilityModule, 'accessibility', livePage),
  ] : [];
  return grade.gradeScan({ results, livePage, tls, targetUrl });
}

describe('gradeScan: what each category reads out of a real URL scan', () => {
  it('control: a hardened, accessible, fast, TLS 1.3 site is an A in every category', async () => {
    const g = await scan(page(HARDENED, PAGE_OK));
    assert.deepEqual(g.categories.headers.deductions, [], JSON.stringify(g.categories.headers.deductions));
    assert.deepEqual(g.categories.a11y.deductions, [], JSON.stringify(g.categories.a11y.deductions));
    assert.deepEqual(g.categories.perf.deductions, []);
    assert.equal(g.grade, 'A');
    assert.equal(g.checkedCount, 4);
  });

  it('missing HSTS and CSP (and no framing protection) lower headers; hardened headers on the same page do not', async () => {
    const bare = await scan(page(BARE, PAGE_OK));
    const ids = bare.categories.headers.deductions.map((d) => d.id);
    assert.ok(ids.includes('web-headers:live-missing-hsts') && ids.includes('web-headers:live-missing-csp'), ids.join());
    assert.ok(bare.categories.headers.score <= 55);
    assert.notEqual(bare.grade, 'A');
    assert.equal((await scan(page(HARDENED, PAGE_OK))).categories.headers.score, 100);
  });

  it('accessibility errors on the real module lower a11y; the clean page does not', async () => {
    const bad = await scan(page(HARDENED, PAGE_BAD));
    assert.equal(bad.categories.a11y.checked, true, bad.categories.a11y.reason);
    assert.ok(bad.categories.a11y.score < 100, JSON.stringify(bad.categories.a11y));
    assert.ok(bad.categories.a11y.deductions.some((d) => d.id === 'a11y:img-alt'));
    assert.equal((await scan(page(HARDENED, PAGE_OK))).categories.a11y.score, 100);
  });

  it('an unreachable page: nothing is checked and the result is not graded, not an F and not an A', async () => {
    const g = await scan(null, { status: 'unreachable', reason: 'the TLS handshake did not complete (ENOTFOUND)' });
    assert.equal(g.grade, null);
    assert.equal(g.checkedCount, 0);
    assert.deepEqual(g.notChecked.map((n) => n.category).sort(), ['a11y', 'headers', 'perf', 'tls']);
    assert.match(g.summary, /Not graded: 0 of 4 categories checked/);
  });

  it('a blocked page (HTTP 403) says so and withholds the grade: its headers are not the site\'s', async () => {
    const g = await scan(page(BARE, '<html><body>Access denied</body></html>', { status: 403 }));
    assert.equal(g.grade, null);
    for (const c of ['headers', 'a11y', 'perf']) assert.match(g.categories[c].reason, /HTTP 403/);
    assert.equal(g.categories.tls.checked, true, 'the handshake does not depend on the page status');
  });

  it('an SPA shell is not an accessibility pass: a11y is not checked, with the module\'s own reason', async () => {
    const shell = '<!doctype html><html lang="en"><head><title>App</title></head><body><div id="root"></div><script src="/app.js"></script></body></html>';
    const g = await scan(page(HARDENED, shell));
    assert.equal(g.categories.a11y.checked, false);
    assert.match(g.categories.a11y.reason, /built in the browser/);
    assert.notEqual(g.grade, 'A', 'an unmeasured category can never ride to an A');
    assert.equal(g.grade, 'B');
  });

  it('a JSON API host: a11y is not checked (the module says so); headers and TLS still grade it', async () => {
    const json = page(new Headers({ ...Object.fromEntries(HARDENED.entries()), 'content-type': 'application/json' }), '{"ok":true}', { isJson: true });
    const g = await scan(json);
    assert.equal(g.categories.a11y.checked, false);
    assert.equal(g.categories.headers.checked, true);
    assert.equal(g.grade, 'B');
  });

  it('a module that did not finish inside the scan budget leaves its category not checked', () => {
    const g = grade.gradeScan({ results: [], livePage: page(HARDENED, PAGE_OK), tls: TLS_OK, targetUrl: 'https://site.example' });
    assert.match(g.categories.headers.reason, /did not finish/);
    assert.equal(g.grade, null);
  });
});

// ── a module that crashed is not a module that found nothing ────────────────

/** A real TestResult: the module runs into it, then the runner ends it as it does in a scan. */
async function realResult(Mod, name, livePage) {
  const r = new TestResult(name);
  await new Mod().run(r, { targetUrl: 'https://site.example', livePage });
  if (r.blockingErrorChecks.length > 0) { r.fail(`${r.blockingErrorChecks.length} error(s): x`); r.failedOnFindings = true; } else r.pass();
  return r;
}
/** What the runner records when a module throws or times out (runner.js result.fail(err)). */
function crashed(name, message = 'Module timed out after 30000ms') {
  const r = new TestResult(name);
  r.fail(new Error(message));
  return r;
}
async function gradeWith(overrides, livePage = page(BARE, PAGE_OK)) {
  const results = {
    webHeaders: await realResult(WebHeadersModule, 'webHeaders', livePage),
    cookieSecurity: await realResult(CookieSecurityModule, 'cookieSecurity', livePage),
    accessibility: await realResult(AccessibilityModule, 'accessibility', livePage),
    ...overrides,
  };
  // Both shapes reach gradeScan: the instance, and its toJSON() as the routes keep it.
  const asInstances = grade.gradeScan({ results: Object.values(results), livePage, tls: TLS_OK, targetUrl: 'https://site.example' });
  const asJson = grade.gradeScan({ results: Object.values(results).map((r) => r.toJSON()), livePage, tls: TLS_OK, targetUrl: 'https://site.example' });
  assert.deepEqual(asJson, asInstances, 'the grade must not depend on instance vs toJSON');
  return asJson;
}

describe('gradeScan: a module that failed to run is not checked (Doctrine #1)', () => {
  it('control: the same page with completed modules gets its real score (no HSTS/CSP -> D)', async () => {
    const g = await gradeWith({});
    assert.equal(g.categories.headers.checked, true);
    assert.ok(g.categories.headers.score <= 55, `${g.categories.headers.score}`);
    assert.notEqual(g.grade, 'A');
  });

  it('a crashed webHeaders module: headers not checked, grade withheld (not an A on a page with no headers)', async () => {
    const g = await gradeWith({ webHeaders: crashed('webHeaders') });
    assert.equal(g.categories.headers.checked, false);
    assert.match(g.categories.headers.reason, /security headers check failed to run \(timed out before finishing/);
    assert.equal(g.grade, null);
    assert.match(g.withheldReason, /Security headers must be checked/);
  });

  it('a crashed cookieSecurity module is not silently dropped: headers is not checked and names the cookie check', async () => {
    const g = await gradeWith({ cookieSecurity: crashed('cookieSecurity') });
    assert.equal(g.categories.headers.checked, false);
    assert.match(g.categories.headers.reason, /cookie check failed to run/);
    assert.equal(g.grade, null);
  });

  it('a crashed accessibility module: a11y not checked and the grade is capped at B, not an A', async () => {
    const hardened = page(HARDENED, PAGE_OK);
    const ok = await gradeWith({}, hardened);
    assert.equal(ok.grade, 'A', 'control: completed modules on a clean page');
    const g = await gradeWith({ accessibility: crashed('accessibility') }, hardened);
    assert.equal(g.categories.a11y.checked, false);
    assert.match(g.categories.a11y.reason, /accessibility check failed to run/);
    assert.equal(g.grade, 'B');
  });

  it('control pair: a module that FINISHED with blocking findings is checked and scored, unlike a crash', async () => {
    const g = await gradeWith({}, page(new Headers({ 'content-security-policy': "script-src 'unsafe-eval'", 'strict-transport-security': 'max-age=31536000' }), PAGE_OK));
    const mod = await realResult(WebHeadersModule, 'webHeaders', page(new Headers({ 'content-security-policy': "script-src 'unsafe-eval'" }), PAGE_OK));
    assert.equal(mod.status, 'failed', 'the runner marks a module with a blocking error as failed');
    assert.equal(g.categories.headers.checked, true);
    assert.ok(g.categories.headers.deductions.some((d) => d.severity === 'error'));
  });

  it('skipped, pending, and a result with no summary line are not checked either', async () => {
    const skipped = new TestResult('webHeaders'); skipped.skip('incremental');
    const pending = new TestResult('webHeaders');
    const empty = new TestResult('webHeaders'); empty.pass();
    for (const m of [skipped, pending, empty]) {
      const g = await gradeWith({ webHeaders: m });
      assert.equal(g.categories.headers.checked, false, m.status);
      assert.equal(g.grade, null);
    }
  });
});

describe('gradeScan: TLS and performance evidence', () => {
  const tlsOf = (tls, targetUrl) => grade.tlsEvidence({ tls, targetUrl: targetUrl || 'https://site.example' });
  const ids = (e) => e.findings.map((f) => `${f.id}:${f.severity}`);

  it('control pair: TLS 1.3 with a valid certificate is clean; TLS 1.2 is a note, not a fault', () => {
    assert.deepEqual(tlsOf(TLS_OK).findings, []);
    assert.deepEqual(ids(tlsOf({ ...TLS_OK, protocol: 'TLSv1.2' })), ['tls:no-tls13:info']);
  });

  it('an untrusted certificate is critical and carries the verifier\'s reason', () => {
    const e = tlsOf({ ...TLS_OK, authorized: false, authorizationError: 'DEPTH_ZERO_SELF_SIGNED_CERT' });
    assert.deepEqual(ids(e), ['tls:untrusted-certificate:critical']);
    assert.match(e.findings[0].label, /DEPTH_ZERO_SELF_SIGNED_CERT/);
  });

  it('a deprecated protocol is an error; a certificate near expiry warns, then errors', () => {
    assert.deepEqual(ids(tlsOf({ ...TLS_OK, protocol: 'TLSv1.1' })), ['tls:legacy-protocol:error']);
    assert.deepEqual(ids(tlsOf({ ...TLS_OK, daysToExpiry: 10 })), ['tls:cert-expiring:warning']);
    assert.deepEqual(ids(tlsOf({ ...TLS_OK, daysToExpiry: 2 })), ['tls:cert-expiring:error']);
    assert.deepEqual(tlsOf({ ...TLS_OK, daysToExpiry: 14 }).findings, [], 'control: 14 days is the boundary, not a finding');
  });

  it('plain http is graded (critical), not skipped: there is no TLS and the report says so', () => {
    const e = tlsOf(undefined, 'http://site.example');
    assert.equal(e.checked, true);
    assert.deepEqual(ids(e), ['tls:served-over-http:critical']);
  });

  it('an unreachable handshake and a probe that never ran are both not checked', () => {
    assert.equal(tlsOf({ status: 'unreachable', reason: 'no TLS handshake within 6 s' }).checked, false);
    assert.equal(tlsOf(undefined).checked, false);
    assert.match(tlsOf(undefined).reason, /no TLS handshake was attempted/);
  });

  it('performance: a fast, compressed page is clean; a slow, heavy, uncompressed one is not', () => {
    const fast = grade.perfEvidence({ livePage: page(HARDENED, PAGE_OK) });
    assert.deepEqual(fast.findings, []);
    assert.equal(fast.measured.ttfbMs, 120);
    const big = 'x'.repeat(1_200_000);
    const slow = grade.perfEvidence({ livePage: page(BARE, big, { timing: { ttfbMs: 2400, totalMs: 3000 } }) });
    assert.deepEqual(slow.findings.map((f) => `${f.id}:${f.severity}`).sort(), ['perf:heavy-document:warning', 'perf:no-compression:warning', 'perf:slow-ttfb:error']);
    assert.equal(grade.scoreCategory(slow.findings).score, 100 - 30 - 15 - 15);
  });

  it('performance with no recorded timing is not checked, not a pass', () => {
    const e = grade.perfEvidence({ livePage: { status: 200, headers: BARE, html: '<html></html>' } });
    assert.equal(e.checked, false);
    assert.match(e.reason, /no response timing/);
  });

  it('a small uncompressed page is not penalised for compression (control for the threshold)', () => {
    assert.deepEqual(grade.perfEvidence({ livePage: page(BARE, '<html>tiny</html>') }).findings, []);
  });
});

// ── share text ───────────────────────────────────────────────────────────────

describe('renderGradeShareText', () => {
  it('names the host, the letter, each category and the link; says nothing more', () => {
    const g = grade.gradeSite({ headers: GOOD, tls: GOOD, a11y: GOOD, perf: GOOD });
    const text = grade.renderGradeShareText(g, 'https://site.example', 'https://gatetest.io/web?s=abc');
    assert.match(text, /^site\.example: website grade A \(security headers A, tls A, accessibility A, performance A\)\./);
    assert.ok(text.endsWith('https://gatetest.io/web?s=abc'));
  });

  it('a withheld grade shares as "not graded", never a letter', () => {
    const g = grade.gradeSite({ headers: GOOD, tls: { checked: false, reason: 'x' }, a11y: GOOD, perf: GOOD });
    const text = grade.renderGradeShareText(g, 'https://site.example', '');
    assert.match(text, /^site\.example: not graded, 3 of 4 categories checked/);
    assert.doesNotMatch(text, /website grade/);
  });
});

// ── the TLS probe ────────────────────────────────────────────────────────────

describe('probeTls', () => {
  it('records what the handshake negotiated (injected socket)', async () => {
    const calls = [];
    const connect = (opts, onSecure) => {
      calls.push(opts);
      const socket = {
        authorized: true, authorizationError: null,
        getProtocol: () => 'TLSv1.3',
        getPeerCertificate: () => ({ valid_to: 'Jan  1 00:00:00 2030 GMT' }),
        on() {}, destroy() { socket.destroyed = true; },
      };
      setImmediate(onSecure);
      return socket;
    };
    const r = await probeTls('https://site.example:8443', { _connect: connect, _lookup: () => {}, _now: () => Date.parse('2029-12-22T00:00:00Z') });
    assert.deepEqual(r, { status: 'ok', protocol: 'TLSv1.3', authorized: true, authorizationError: null, daysToExpiry: 10 });
    assert.equal(calls[0].port, 8443);
    assert.equal(calls[0].servername, 'site.example');
    assert.equal('rejectUnauthorized' in calls[0], false, 'verification stays on (Node default); a failure is classified from the error event');
  });

  it('an untrusted certificate is reported, with the verifier\'s reason', async () => {
    const connect = (_o, onSecure) => {
      const s = { authorized: false, authorizationError: 'CERT_HAS_EXPIRED', getProtocol: () => 'TLSv1.2', getPeerCertificate: () => ({}), on() {}, destroy() {} };
      setImmediate(onSecure);
      return s;
    };
    const r = await probeTls('https://site.example', { _connect: connect });
    assert.equal(r.status, 'ok');
    assert.equal(r.authorized, false);
    assert.equal(r.authorizationError, 'CERT_HAS_EXPIRED');
    assert.equal(r.daysToExpiry, null);
  });

  // Verification is on: a chain that does not verify arrives as an 'error' event with the verifier's code.
  const errorConnect = (code) => () => ({
    on(ev, fn) { if (ev === 'error') setImmediate(() => fn(Object.assign(new Error(`verify failed: ${code}`), { code }))); },
    destroy() {},
  });
  const VERIFY_CODES = [
    'CERT_HAS_EXPIRED', 'CERT_NOT_YET_VALID', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'SELF_SIGNED_CERT_IN_CHAIN',
    'UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'UNABLE_TO_GET_ISSUER_CERT', 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY',
    'ERR_TLS_CERT_ALTNAME_INVALID', 'CERT_UNTRUSTED', 'CERT_REVOKED', 'HOSTNAME_MISMATCH',
  ];

  it('every certificate-verification code is a measurement: authorized:false with the code, graded critical', async () => {
    for (const code of VERIFY_CODES) {
      const r = await probeTls('https://site.example', { _connect: errorConnect(code) });
      assert.deepEqual(r, { status: 'ok', protocol: null, authorized: false, authorizationError: code, daysToExpiry: null }, code);
      const e = grade.tlsEvidence({ tls: r, targetUrl: 'https://site.example' });
      assert.equal(e.checked, true, code);
      assert.deepEqual(e.findings.map((f) => `${f.id}:${f.severity}`), ['tls:untrusted-certificate:critical'], code);
      assert.match(e.findings[0].label, new RegExp(code));
      assert.equal(grade.scoreCategory(e.findings).score, 0, `${code}: null protocol and expiry must not break the rubric`);
    }
  });

  it('an expired certificate reads as critical, not as a note about expiry', async () => {
    const r = await probeTls('https://site.example', { _connect: errorConnect('CERT_HAS_EXPIRED') });
    const g = grade.gradeSite({ headers: GOOD, a11y: GOOD, perf: GOOD, tls: grade.tlsEvidence({ tls: r, targetUrl: 'https://site.example' }) });
    assert.equal(g.categories.tls.grade, 'F');
    assert.equal(g.grade, 'F');
  });

  it('an altname (hostname) mismatch is critical too', async () => {
    const r = await probeTls('https://site.example', { _connect: errorConnect('ERR_TLS_CERT_ALTNAME_INVALID') });
    assert.equal(r.authorized, false);
    assert.equal(grade.tlsEvidence({ tls: r, targetUrl: 'https://site.example' }).findings[0].severity, 'critical');
  });

  it('control: network errors and a non-verification handshake error are NOT checked, never an untrusted-certificate finding', async () => {
    for (const code of ['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'ERR_TLS_HANDSHAKE_TIMEOUT', 'ERR_SSL_WRONG_VERSION_NUMBER', undefined]) {
      const r = await probeTls('https://site.example', { _connect: errorConnect(code) });
      assert.equal(r.status, 'unreachable', String(code));
      const e = grade.tlsEvidence({ tls: r, targetUrl: 'https://site.example' });
      assert.equal(e.checked, false, String(code));
    }
  });

  it('source guard: the probe never switches certificate verification off', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/lib/site-grade-probe.js'), 'utf8');
    assert.doesNotMatch(src, /rejectUnauthorized\s*:\s*false/);
  });

  it('a socket error is "unreachable" with the code, never a throw', async () => {
    const connect = () => ({ on(ev, fn) { if (ev === 'error') setImmediate(() => fn(Object.assign(new Error('x'), { code: 'ECONNREFUSED' }))); }, destroy() {} });
    const r = await probeTls('https://site.example', { _connect: connect });
    assert.equal(r.status, 'unreachable');
    assert.match(r.reason, /ECONNREFUSED/);
  });

  it('a handshake that never completes is "unreachable" at the timeout', async () => {
    const connect = () => ({ on() {}, destroy() {} });
    const t0 = Date.now();
    const r = await probeTls('https://site.example', { _connect: connect, timeoutMs: 40 });
    assert.equal(r.status, 'unreachable');
    assert.match(r.reason, /no TLS handshake within/);
    // Over 200x the 40 ms deadline: "gave up at the timeout" versus "waited on a handshake that never comes".
    assert.ok(Date.now() - t0 < 10_000);
  });

  it('a synchronous throw from connect is contained', async () => {
    const r = await probeTls('https://site.example', { _connect: () => { throw new Error('boom'); } });
    assert.equal(r.status, 'unreachable');
  });

  it('http and unparseable targets are not probed', async () => {
    for (const u of ['http://site.example', 'not a url']) {
      const r = await probeTls(u, { _connect: () => { throw new Error('must not connect'); } });
      assert.equal(r.status, 'unreachable', u);
    }
  });

  it('refuses a private or reserved IP literal itself: Node never calls lookup for a literal', async () => {
    for (const u of ['https://127.0.0.1', 'https://10.0.0.5:8443', 'https://169.254.169.254', 'https://[::1]']) {
      const r = await probeTls(u, { _connect: () => { throw new Error('must not connect'); } });
      assert.deepEqual(r, { status: 'unreachable', reason: 'resolves-to-private-address' }, u);
    }
  });

  it('control: a public IP literal is probed (no servername for a literal)', async () => {
    const calls = [];
    const connect = (o, onSecure) => {
      calls.push(o);
      const s = { authorized: true, getProtocol: () => 'TLSv1.3', getPeerCertificate: () => ({}), on() {}, destroy() {} };
      setImmediate(onSecure);
      return s;
    };
    const r = await probeTls('https://93.184.216.34', { _connect: connect });
    assert.equal(r.status, 'ok');
    assert.equal(calls[0].host, '93.184.216.34');
    assert.equal('servername' in calls[0], false);
  });

  it('refuses a name that resolves to a private address, at connect time (rebinding guard)', async () => {
    // The default lookup is the guarded one: localhost resolves to loopback and must be refused.
    const r = await probeTls('https://localhost:9', { timeoutMs: 2000 });
    assert.equal(r.status, 'unreachable');
    assert.match(r.reason, /resolves-to-private-address/);
  });
});

describe('probeTls against a real TLS server', () => {
  let key;
  let cert;
  try {
    const dir = makeTempDir('gt-sitegrade-cert-');
    key = path.join(dir, 'k.pem');
    cert = path.join(dir, 'c.pem');
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert, '-days', '30', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  } catch {
    key = null; // error-ok — no openssl on this machine; the injected-socket cases above still run
  }

  it('a real self-signed server goes through the verification-error path and grades TLS critical', { skip: !key && 'openssl is not available here' }, async () => {
    const server = tlsLib.createServer({ key: fs.readFileSync(key), cert: fs.readFileSync(cert) }, (s) => s.end());
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const r = await probeTls(`https://localhost:${server.address().port}`, { _lookup: (host, opts, cb) => (opts && opts.all ? cb(null, [{ address: '127.0.0.1', family: 4 }]) : cb(null, '127.0.0.1', 4)) });
      assert.equal(r.status, 'ok', 'a verification failure is a measurement, not unreachable');
      assert.equal(r.authorized, false);
      assert.equal(r.authorizationError, 'DEPTH_ZERO_SELF_SIGNED_CERT');
      assert.equal(r.protocol, null);
      assert.equal(r.daysToExpiry, null);
      const g = grade.gradeSite({ headers: GOOD, a11y: GOOD, perf: GOOD, tls: grade.tlsEvidence({ tls: r, targetUrl: `https://localhost:${server.address().port}` }) });
      assert.equal(g.categories.tls.grade, 'F');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe('normalizeSiteGrade: a grade restored from a shared link is untrusted', () => {
  const real = () => grade.gradeSite({ headers: GOOD, tls: GOOD, a11y: GOOD, perf: GOOD });

  it('control: a real grade (graded, and withheld) passes unchanged', () => {
    const g = real();
    assert.equal(grade.normalizeSiteGrade(JSON.parse(JSON.stringify(g))).grade, 'A');
    const w = grade.gradeSite({ headers: GOOD });
    assert.equal(grade.normalizeSiteGrade(JSON.parse(JSON.stringify(w))).grade, null);
  });

  it('anything partial or mistyped is null, never a throw', () => {
    const base = JSON.parse(JSON.stringify(real()));
    const bad = [
      undefined, null, 'A', 7, [], {},
      { grade: 'A' },
      { ...base, categories: undefined },
      { ...base, categories: { headers: base.categories.headers } },
      { ...base, categories: { ...base.categories, tls: null } },
      { ...base, categories: { ...base.categories, tls: { ...base.categories.tls, deductions: 'x' } } },
      { ...base, categories: { ...base.categories, tls: { ...base.categories.tls, deductions: [{}] } } },
      { ...base, grade: 'S' },
      { ...base, grade: 'A', score: null },
      { ...base, summary: 5 },
      { ...base, checkedCount: 'four' },
    ];
    for (const b of bad) assert.equal(grade.normalizeSiteGrade(b), null, JSON.stringify(b));
  });

  it('the card renders only a normalised grade (source contract) and guards scannedAt', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website/app/components/SiteGradeCard.tsx'), 'utf8');
    assert.match(src, /normalizeSiteGrade\(raw\)/);
    assert.match(src, /if \(!siteGrade\) return <MalformedGrade \/>/);
    assert.match(src, /Not graded: this result carried no valid grade/);
    assert.match(src, /typeof scannedAt === "string"/);
    assert.match(src, /siteGrade: unknown/);
  });
});
