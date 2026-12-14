'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1an-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1an-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const AsyncIterationModule = require('../src/modules/async-iteration');
const WebHeadersModule = require('../src/modules/web-headers');
const { ruleIdentity } = require('../src/core/rule-identity');
const { minDistinctRepos } = require('../src/core/rule-standing');

const APPLIED = ['async-iteration:async-predicate', 'async-iteration:async-foreach', 'web-headers:cors-wildcard-with-credentials'];
const PROMOTED = ['async-iteration:async-predicate', 'async-iteration:async-foreach'];
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanWith(Mod, relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w40-'));
  try {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1an Wave 40 — async-iteration & web-headers standing promotion and FP fixes', () => {
  it('promotes async-iteration rules to proven and honestly holds web-headers:cors-wildcard-with-credentials under holdout-w49-2026-11-30 with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    for (const ruleId of PROMOTED) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true, `${ruleId} must be proven with controlPair`);
      assert.ok(e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05 && e.distinctRepos >= minDistinctRepos(e.tp), `${ruleId} failed standing bar`);
    }
    // Note: web-headers:cors-wildcard-with-credentials earned proven standing in Wave 50 (P2.1ax,
    // 156/158 across 136 repos, lb 0.9550) while strictly preserving holdout-w49-2026-11-30's FP.
    const cors = ledger.rules.find((r) => r.ruleId === 'web-headers:cors-wildcard-with-credentials');
    assert.ok(cors, 'web-headers:cors-wildcard-with-credentials missing from ledger');
    assert.notEqual(cors.standing, 'unproven');
    assert.equal(cors.standing, 'proven');
    assert.equal(cors.controlPair, true);
    assert.ok(cors.lowerBound >= 0.95, 'web-headers:cors-wildcard-with-credentials lowerBound must clear 0.95 after Wave 50 while preserving holdout FP');
    assert.ok(Array.isArray(cors.judged) && cors.judged.some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive > 0), 'holdout-w49-2026-11-30 must be preserved in web-headers:cors-wildcard-with-credentials judged sources');
    assert.ok(cors.judged.some((j) => j.source === 'p2-1an-real-world-oss-2026-12-05'), 'wave 40 judged source must be preserved');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned 40-hex SHAs, and >= 10 clean negative controls', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual([...verdictsDoc.apply].sort(), [...APPLIED].sort());
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded for ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid/overlap: ${r.slug}`);
    }
  });

  // control-pair: async-iteration:async-predicate
  it('async-iteration:async-predicate ignores async-capable wrappers/builders while flagging Array predicates', async () => {
    const safe = await scanWith(AsyncIterationModule, 'src/s.ts', 'await Bluebird.resolve(x).filter(async (a) => ok(a));\nawait scramjet.fromArray(x).filter(async (a) => ok(a)).toArray();\nawait new AsyncArray(x).filter(async (a) => ok(a));\n$$(".r").filter(async (e) => e.isDisplayed());\nelement.all(by.css(".r")).filter(async (e) => e.isDisplayed());\n"Lines".filter(async (r) => ok(r));\nhandlers.chatType("group").filter(async (c) => ok(c)).use(fn);\nxsql().where({ a: 1 }).filter(async (r) => r).read("t");\nx.filter((a) => a > 0);\n');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'async-iteration:async-predicate'), []);
    const vuln = await scanWith(AsyncIterationModule, 'src/v.ts', [
      'items.filter(async (x) => await ok(x));',
      '(await page.$$("btn")).filter(async (b) => b.isVisible());',
      'items.some(async (x) => await ok(x));',
      'items.filter(async (id) => (await getClient()).get(id));',
      'items.filter(async (x) => check(x)).map((y) => store.get(y));',
    ].join('\n'));
    assert.equal(vuln.filter((h) => h.ruleId === 'async-iteration:async-predicate').length, 5);
  });

  // control-pair: async-iteration:async-foreach
  it('async-iteration:async-foreach ignores awaited streams/cursors/AsyncArray while flagging Array forEach & bypasses', async () => {
    const safe = await scanWith(AsyncIterationModule, 'src/s.ts', [
      'await readable.forEach(async (c) => run(c));',
      'await cursor.forEach(async (d) => save(d));',
      'await fileStream.forEach(async (chunk) => handle(chunk));',
      'await collection.find({ active: true }).forEach(async (d) => save(d));',
      'await collection.find({ a: 1 }).sort({ b: 1 }).forEach(async (d) => save(d));',
      'await aggregate([{ $match: {} }]).forEach(async (d) => save(d));',
      'await fs.promises.glob("*.js").forEach(async (f) => check(f));',
      'await db.col("x").cursor().forEach(async (d) => save(d));',
      'await new AsyncArray(x).forEach(async (a) => save(a));',
      'x.forEach((a) => log(a));',
    ].join('\n'));
    assert.deepEqual(safe.filter((h) => h.ruleId === 'async-iteration:async-foreach'), []);
    const vuln = await scanWith(AsyncIterationModule, 'src/v.ts', [
      'items.forEach(async (x) => { await save(x); });',
      'await Object.entries(m).forEach(async ([k, v]) => { await save(k, v); });',
      '(await fetchItems()).forEach(async (x) => { await save(x); });',
      'await items.forEach(async (x) => { await save(x); });',
      'await users.forEach(async (u) => { await notify(u); });',
      'await this.rows.forEach(async (r) => { await process(r); });',
      'const user = await getUser()',
      'items.forEach(async (x) => { await save(x); })',
      'const other = await getUser()',
      'cursor.forEach(async (x) => { await save(x); })',
      'items.forEach(async (req) => {',
      '  const val = getStore().get(req.id);',
      '  await save(val);',
      '});',
    ].join('\n'));
    assert.equal(vuln.filter((h) => h.ruleId === 'async-iteration:async-foreach').length, 9);
  });

  // control-pair: web-headers:cors-wildcard-with-credentials
  it('web-headers:cors-wildcard-with-credentials ignores comments/branches while flagging JS, _headers, netlify.toml, vercel.json wildcards', async () => {
    const safe = await scanWith(WebHeadersModule, 'src/s.js', '// res.setHeader("Access-Control-Allow-Origin", "*");\n// res.setHeader("Access-Control-Allow-Credentials", "true");\n/** **Access-Control-Allow-Origin** **Access-Control-Allow-Credentials** true */\nres.setHeader("Access-Control-Allow-Origin", /* "*" */ origin); // Access-Control-Allow-Origin: *\nif (ok(origin)) {\n  res.setHeader("Access-Control-Allow-Origin", origin);\n  res.setHeader("Access-Control-Allow-Credentials", "true");\n} else {\n  res.setHeader("Access-Control-Allow-Origin", "*");\n}\n');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials'), []);
    const safePhp = await scanWith(WebHeadersModule, 'api.php', '<?php\n# header("Access-Control-Allow-Origin: *");\n// header("Access-Control-Allow-Credentials: true");\n');
    assert.deepEqual(safePhp.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials'), []);
    const safeHdr = await scanWith(WebHeadersModule, '_headers', '/*\n  # Access-Control-Allow-Origin: *\n  # Access-Control-Allow-Credentials: true\n');
    assert.deepEqual(safeHdr.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials'), []);
    const vulnJs = await scanWith(WebHeadersModule, 'server.js', 'res.setHeader("Access-Control-Allow-Origin", "*");\nres.setHeader("X-Note", "something else");\nres.setHeader("Access-Control-Allow-Credentials", "true");\n');
    const vulnExpress = await scanWith(WebHeadersModule, 'express.js', 'app.use("/api/*", (req, res, next) => {\n  res.setHeader("Access-Control-Allow-Origin", "*");\n  res.setHeader("Access-Control-Allow-Credentials", "true");\n  next();\n});\n');
    const vulnHeaders = await scanWith(WebHeadersModule, '_headers', '/*\n  Access-Control-Allow-Origin: *\n  Access-Control-Allow-Credentials: true\n');
    const vulnNetlify = await scanWith(WebHeadersModule, 'netlify.toml', '[[headers]]\n  for = "/*"\n  [headers.values]\n    Access-Control-Allow-Origin = "*"\n    Access-Control-Allow-Credentials = "true"\n');
    const vulnVercel = await scanWith(WebHeadersModule, 'vercel.json', '{"headers":[{"source":"/api/*","headers":[{"key":"Access-Control-Allow-Credentials",\n"value":"true"},{"key":"Access-Control-Allow-Origin",\n"value":"*"}]}]}\n');
    for (const [label, hits] of [['js', vulnJs], ['express', vulnExpress], ['_headers', vulnHeaders], ['netlify.toml', vulnNetlify], ['vercel.json', vulnVercel]]) {
      assert.equal(hits.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials').length, 1, `${label} must fire`);
    }
  });

  it('async-iteration:async-foreach stays strictly O(n) linear-time on adversarial chained .find().sort() payloads (no ReDoS)', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w40-redos-'));
    try {
      const mod = new AsyncIterationModule();
      for (const n of [500, 2000]) {
        const file = path.join(dir, `adv-${n}.js`);
        const payload = `async function f() { await a(${'db,'.repeat(n)}1).find(x)${'.sort()'.repeat(n)}.other.forEach(async (i) => { await run(i); }); }\n`;
        fs.writeFileSync(file, payload, 'utf8');
        const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
        const t0 = performance.now();
        mod._scanFile(file, dir, result);
        const elapsedMs = performance.now() - t0;
        assert.ok(elapsedMs < 200, `n=${n} took ${elapsedMs.toFixed(1)} ms (must be < 200 ms)`);
        const hits = result.checks.filter((c) => !c.passed && ruleIdentity(c) === 'async-iteration:async-foreach');
        assert.equal(hits.length, 1, `adversarial non-cursor receiver at n=${n} must still fire`);
      }
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('web-headers:cors-wildcard-with-credentials stays strictly O(L) linear-time on 450 KB+ minified single-line bundles', async () => {
    const pad = 'var a="abcdef";'.repeat(30000); // ~450 KB, 30,000 string literals on one line
    const t0 = performance.now();
    const vuln = await scanWith(WebHeadersModule, 'bundle.js', `${pad}res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Credentials","true");`);
    const safe = await scanWith(WebHeadersModule, 'bundle.js', `${pad}// res.setHeader("Access-Control-Allow-Origin","*");res.setHeader("Access-Control-Allow-Credentials","true");`);
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 10000, `450 KB minified bundle scan took ${elapsedMs.toFixed(1)} ms (must stay O(L), < 10000 ms)`);
    assert.equal(vuln.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials').length, 1);
    assert.deepEqual(safe.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials'), []);
    const tplSafe = await scanWith(WebHeadersModule, 'tpl.js', 'const h = `\nAccess-Control-Allow-Origin: *` + "x"; // Access-Control-Allow-Credentials: true\nconst k = `\nhi\n`; // Access-Control-Allow-Origin: * Access-Control-Allow-Credentials: true\n');
    assert.deepEqual(tplSafe.filter((h) => h.ruleId === 'web-headers:cors-wildcard-with-credentials'), []);
  });
});
