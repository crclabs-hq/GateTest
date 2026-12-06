'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ak-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1ak-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');

const PerformanceModule = require('../src/modules/performance');
const ErrorSwallowModule = require('../src/modules/error-swallow');
const { ruleIdentity } = require('../src/core/rule-identity');

const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanFiles(Mod, files, method = 'run') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w37-rel-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const abs = path.join(dir, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, body, 'utf8');
    }
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    const mod = new Mod();
    if (method === 'run') await mod.run(result, { projectRoot: dir, hosted: true, config: { thresholds: { maxBundleSizeKB: 500 } }, getModuleConfig: () => ({}) });
    else mod[method](dir, result);
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

describe('P2.1ak Wave 37 — performance & error-swallow standing promotion and FP fixes', () => {
  it('promotes error-swallow:log-and-eat to proven and honestly holds perf:render-blocking under holdout-w49-2026-11-30 with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    const es = ledger.rules.find((r) => r.ruleId === 'error-swallow:log-and-eat');
    assert.ok(es, 'error-swallow:log-and-eat missing from ledger');
    assert.equal(es.standing, 'proven');
    assert.equal(es.controlPair, true);
    assert.ok(es.n >= 73 && es.lowerBound >= 0.95 && es.fp / es.n <= 0.05, 'error-swallow:log-and-eat standing bar failed');

    const rb = ledger.rules.find((r) => r.ruleId === 'perf:render-blocking');
    assert.ok(rb, 'perf:render-blocking missing from ledger');
    assert.notEqual(rb.standing, 'proven');
    assert.equal(rb.standing, 'unproven');
    assert.equal(rb.controlPair, true);
    assert.ok(rb.lowerBound < 0.95, 'perf:render-blocking lowerBound must remain below 0.95 with holdout FPs');
    assert.ok(Array.isArray(rb.judged) && rb.judged.some((j) => j.source === 'holdout-w49-2026-11-30' && j.falsePositive > 0), 'holdout-w49-2026-11-30 must be preserved in perf:render-blocking judged sources');
    assert.ok(rb.judged.some((j) => j.source === 'p2-1ak-real-world-oss-2026-12-05'), 'wave 37 judged source must be preserved');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls, and pinned 40-hex SHAs', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['error-swallow:log-and-eat', 'perf:render-blocking']);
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
    assert.ok(proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  // control-pair: perf:render-blocking
  it('perf:render-blocking skips comments, inline document.write, testrunner/docs, single-quoted module, and relative ../ pre-paint guards while flagging blocking head scripts', async () => {
    const safe = await scanFiles(PerformanceModule, {
      'index.html': '<html><head><!-- <script src="old.js"></script> --><script>document.write(\'<script src="dyn.js"><\\/script>\');</script><script type=\'module\' src="app.js"></script><script src="b.js" defer></script></head><body></body></html>',
      'src/debug/debug.html': '<html><head><script src="../shared/theme-init.js"></script></head><body></body></html>',
      'src/shared/theme-init.js': '(() => { const t = localStorage.getItem("theme"); document.documentElement.setAttribute("data-theme", t || "dark"); chrome.storage.local.get("theme", (r) => { document.documentElement.setAttribute("data-theme", r.theme); }); })();\n',
      'testrunner.html': '<html><head><script src="qunit.js"></script></head><body></body></html>',
    }, '_checkRenderBlocking');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'perf:render-blocking'), []);
    const vuln = await scanFiles(PerformanceModule, {
      'index.html': '<html><head><script src="https://cdn.jsdelivr.net/npm/chart.js"></script></head><body></body></html>',
    }, '_checkRenderBlocking');
    assert.equal(vuln.filter((h) => h.ruleId === 'perf:render-blocking').length, 1);
  });

  // control-pair: error-swallow:log-and-eat
  it('error-swallow:log-and-eat stays quiet on .catch(function(e){...; return false;}) and multi-statement single-line catches while flagging pure log-only catches', async () => {
    const safe = await scanFiles(ErrorSwallowModule, {
      'src/auth.js': 'function refresh(p) { return p.catch(function (e) { console.warn("fail", e); return false; }); }\nfunction load() { try { return run(); } catch (e) { console.error(e); return null; } }\n',
    });
    assert.deepEqual(safe.filter((h) => h.ruleId === 'error-swallow:log-and-eat' || h.ruleId === 'error-swallow:empty-catch'), []);
    const vuln = await scanFiles(ErrorSwallowModule, {
      'src/sync.js': 'async function sync() { try { await push(); } catch (err) { console.error("sync failed", err); } }\n',
    });
    assert.equal(vuln.filter((h) => h.ruleId === 'error-swallow:log-and-eat').length, 1);
  });

  it('perf:event-cleanup and error-swallow:global-silent-handler stay quiet on minified bundles, options { signal } vars, private #socket WebSockets, and bare callback refs', async () => {
    const perfSafe = await scanFiles(PerformanceModule, {
      'dist/app.min.js': 'window.addEventListener("a",f);window.addEventListener("b",f);window.addEventListener("c",f);',
      'src/runtime.js': 'export function mount(){ const ac = new AbortController(); const opts = { signal: ac.signal }; window.addEventListener("resize", f, opts); window.addEventListener("scroll", f, opts); window.addEventListener("popstate", f, opts); }\n',
      'src/ws.js': 'class C { #socket; open(){ this.#socket = new WebSocket("wss://x"); this.#socket.addEventListener("open",a); this.#socket.addEventListener("message",b); this.#socket.addEventListener("error",c); this.#socket.addEventListener("close",d); } stop(){ this.#socket.close(); } }\n',
    }, '_checkMemoryLeakPatterns');
    assert.deepEqual(perfSafe.filter((h) => h.ruleId === 'perf:event-cleanup'), []);
    const globSafe = await scanFiles(ErrorSwallowModule, {
      'src/boot.js': 'process.on("unhandledRejection", onUnhandled);\n',
      'tests/rej.test.js': 'process.on("unhandledRejection", (e) => { seen.push(e); });\n',
    });
    assert.deepEqual(globSafe.filter((h) => h.ruleId === 'error-swallow:global-silent-handler'), []);
  });
});
