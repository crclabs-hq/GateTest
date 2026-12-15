'use strict';

/**
 * GT-1.4 Doctrine 14 regression & parity tests for CrossFileTaintModule and
 * CFG taint fast paths (prefilter accuracy, lazy param-taint parity, webOnly
 * AST/CFG parity, delimiter-injection cookie candidate parity, and throughput).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const CrossFileTaintModule = require('../src/modules/cross-file-taint');
const { analyzeJsTaint, hasCfgWebSinkCandidate } = require('../src/core/cfg-taint');

function withTempProject(files, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cft-perf-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content, 'utf8');
    }
    return fn(dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

async function runModule(projectRoot, extraConfig = {}) {
  const mod = new CrossFileTaintModule();
  const checks = [];
  const result = {
    addCheck(id, passed, meta = {}) {
      checks.push({ id, passed, ...meta });
    },
  };
  await mod.run(result, { projectRoot, ...extraConfig });
  return checks;
}

describe('CrossFileTaintModule — GT-1.4 fast-path parity & performance', () => {
  it('hasCfgWebSinkCandidate: matches real web-sink handlers and rejects plain object literals with { body/query/headers }', () => {
    for (const src of [
      'export const h = ({ query }, res) => res.redirect(query.to);',
      'function handler({ body, user }, response) { response.send("<b>" + body.name + "</b>"); }',
      'const route = ({ params }, reply) => reply.redirect(params.next);',
      'const u = req.url; res.end("<div>" + u + "</div>");',
      'el.innerHTML = window.location.hash.slice(1);',
      'this.sanitizer.bypassSecurityTrustHtml(input);',
    ]) {
      assert.strictEqual(hasCfgWebSinkCandidate(src), true, `expected true: ${src}`);
    }

    for (const src of [
      'export const cfg = { body: "hello", headers: { accept: "json" }, query: "SELECT 1" };',
      'function formatCard({ body, params, cookies }) { return [body, params, cookies].join(","); }',
      'export function fetchApi(url) { return fetch(url, { method: "POST", headers: {}, body: "{}" }); }',
    ]) {
      assert.strictEqual(hasCfgWebSinkCandidate(src), false, `expected false: ${src}`);
    }
  });

  it('webOnly AST/CFG mode matches full analyzeJsTaint on xss and open-redirect control pairs', () => {
    const cases = [
      {
        name: 'destructured query redirect (vulnerable)',
        code: 'export const h = ({ query }, res) => { res.redirect(query.next); };',
        expectSinks: ['open-redirect'],
      },
      {
        name: 'req.url HTML response XSS (vulnerable)',
        code: 'export function h(req, res) { res.setHeader("Content-Type", "text/html"); res.end("<h1>" + req.url + "</h1>"); }',
        expectSinks: ['xss'],
      },
      {
        name: 'req.get header into open redirect via CFG_REQ_CALL_RE (vulnerable)',
        code: 'export function h(req, res) { const next = req.get("x-next"); res.redirect(next); }',
        expectSinks: ['open-redirect'],
      },
      {
        name: 'legacy url.parse in http response module (vulnerable)',
        code: 'const http = require("http"); const url = require("url"); function h(req, res) { const p = url.parse(req.url); res.setHeader("Location", p.href); }',
        expectSinks: ['open-redirect'],
      },
      {
        name: 'safe literal redirect (quiet control)',
        code: 'export const h = ({ query }, res) => { res.redirect("/dashboard?tab=" + encodeURIComponent(query.tab)); };',
        expectSinks: [],
      },
    ];

    for (const tc of cases) {
      const full = analyzeJsTaint(tc.code, '/app/route.js');
      const webOnly = analyzeJsTaint(tc.code, '/app/route.js', { webOnly: true });
      const filterWeb = (list) => list
        .filter((f) => (f.sink === 'xss' || f.sink === 'open-redirect') && !(f.structural && f.proven === false))
        .map((f) => `${f.sink}:${f.line}`);
      assert.deepStrictEqual(filterWeb(webOnly.findings), filterWeb(full.findings), tc.name);
      for (const expectedSink of tc.expectSinks) {
        assert.ok(webOnly.findings.some((f) => f.sink === expectedSink), `${tc.name}: expected ${expectedSink}`);
      }
      if (tc.expectSinks.length === 0) {
        assert.deepStrictEqual(filterWeb(webOnly.findings), [], tc.name);
      }
    }
  });

  it('lazy paramTaint preserves cross-file call-site taint, digest sanitisers, imported DOM escapers, and cookie delimiter injection', async () => {
    await withTempProject({
      'src/db/users.js': [
        'function findUserById(id) {',
        '  return db.query(`SELECT * FROM users WHERE id = ${id}`);',
        '}',
        'module.exports = { findUserById };',
      ].join('\n'),
      'src/fs/cache.js': [
        'const crypto = require("crypto");',
        'const fs = require("fs");',
        'function readHashed(raw) {',
        '  const key = crypto.createHash("sha256").update(raw).digest("hex");',
        '  return fs.readFileSync("/tmp/cache/" + key);',
        '}',
        'module.exports = { readHashed };',
      ].join('\n'),
      'src/html/escape.js': [
        'function escapeHtml(s) {',
        '  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/\'/g, "&#39;");',
        '}',
        'module.exports = { escapeHtml };',
      ].join('\n'),
      'src/routes/handler.js': [
        'const { findUserById } = require("../db/users");',
        'const { readHashed } = require("../fs/cache");',
        'const { escapeHtml } = require("../html/escape");',
        'function handle(req, res) {',
        '  const userId = req.params.id;',
        '  findUserById(userId);',
        '  readHashed(req.body.key);',
        '  el.innerHTML = escapeHtml(req.query.msg);',
        '}',
        'module.exports = { handle };',
      ].join('\n'),
      'src/routes/cookie-header.js': [
        'function setTrace(req, res) {',
        '  const token = req.cookies.trace;',
        '  res.setHeader("X-Trace", token);',
        '}',
        'module.exports = { setTrace };',
      ].join('\n'),
    }, async (dir) => {
      const checks = await runModule(dir);
      const fails = checks.filter((c) => !c.passed);

      // Cross-file SQLi via lazy _ensureParamTaint MUST fire
      assert.ok(
        fails.some((c) => c.id === 'cross-file-taint:sink:sql-query:src/db/users.js:2' && c.severity === 'error'),
        `expected cross-file SQLi, got: ${JSON.stringify(fails)}`,
      );
      // Digest-sanitised path sink via lazy _ensureParamTaint MUST stay quiet
      assert.strictEqual(
        fails.some((c) => c.file === 'src/fs/cache.js'),
        false,
        `digest-sanitised helper must stay quiet: ${JSON.stringify(fails)}`,
      );
      // Imported DOM escaper resolved from lazy file MUST stay quiet
      assert.strictEqual(
        fails.some((c) => c.sink === 'dom-inject'),
        false,
        `imported escapeHtml must stay quiet: ${JSON.stringify(fails)}`,
      );
      // Cookie delimiter injection on a !hasReqSrc file MUST still fire
      assert.ok(
        fails.some((c) => c.id === 'injection:delimiter:src/routes/cookie-header.js:3'),
        `expected cookie delimiter injection, got: ${JSON.stringify(fails)}`,
      );
    });
  });

  it('scales cleanly across 400 realistic mixed files with zero budget cutoffs and exact detection', async () => {
    const files = {
      'src/db/orders.js': 'function loadOrder(orderId) { return db.query(`SELECT * FROM orders WHERE id = ${orderId}`); }\nmodule.exports = { loadOrder };\n',
      'src/routes/orders.js': 'const { loadOrder } = require("../db/orders");\nexport function getOrder(req) { return loadOrder(req.params.orderId); }\n',
    };
    for (let i = 0; i < 398; i += 1) {
      files[`src/lib/util-${i}.js`] = [
        `const crypto = require("crypto");`,
        `export function buildPayload${i}({ body, headers, query }) {`,
        `  const id = crypto.randomUUID();`,
        `  return { id, body, headers, query, ts: Date.now() };`,
        `}`,
        `export const META_${i} = { body: "v${i}", params: "p${i}" };`,
      ].join('\n');
    }

    await withTempProject(files, async (dir) => {
      const mod = new CrossFileTaintModule();
      let maskedCalls = 0;
      let ensureCalls = 0;
      const origMask = mod._maskedLines.bind(mod);
      mod._maskedLines = (t) => { maskedCalls += 1; return origMask(t); };
      const origEnsure = mod._ensureParamTaint.bind(mod);
      mod._ensureParamTaint = (d) => { ensureCalls += 1; return origEnsure(d); };
      const checks = [];
      const result = { addCheck(id, passed, meta = {}) { checks.push({ id, passed, ...meta }); } };
      await mod.run(result, { projectRoot: dir, _moduleTimeoutMs: 120000 });

      const fails = checks.filter((c) => !c.passed);
      const budgetCut = checks.filter((c) => c.notChecked && c.reasonKind === 'stopped-at-budget');
      assert.strictEqual(budgetCut.length, 0, 'must not stop at budget on 400 files');
      assert.strictEqual(fails.length, 1, `expected exactly 1 planted finding, got: ${JSON.stringify(fails)}`);
      assert.strictEqual(fails[0].id, 'cross-file-taint:sink:sql-query:src/db/orders.js:1');
      // Deterministic complexity proof: only the 1 caller with request sources
      // and its 1 imported callee are masked; 398 unrelated files skip masking.
      assert.strictEqual(ensureCalls, 1, `expected 1 lazy _ensureParamTaint call, got ${ensureCalls}`);
      assert.strictEqual(maskedCalls, 2, `expected 2 _maskedLines calls across 400 files, got ${maskedCalls}`);
    });
  });
});
