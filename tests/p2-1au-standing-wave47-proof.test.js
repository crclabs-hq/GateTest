'use strict';
// control-pair: env-vars:client-exposed
// control-pair: taint:sql-query

const { describe, it } = require('node:test');
const assert = require('node:assert/strict'), fs = require('node:fs'), os = require('node:os'), path = require('node:path');
const ROOT = path.join(__dirname, '..');
const EnvVarsModule = require(path.join(ROOT, 'src/modules/env-vars')), SyntaxModule = require(path.join(ROOT, 'src/modules/syntax'));
const { analyzeJsTaint } = require(path.join(ROOT, 'src/core/cfg-taint')), { TestResult } = require(path.join(ROOT, 'src/core/runner')), { ruleIdentity } = require(path.join(ROOT, 'src/core/rule-identity'));
const readJson = (rel) => JSON.parse(fs.readFileSync(path.join(ROOT, rel), 'utf8'));
const normSlug = (s) => { const m = String(s || '').match(/github\.com\/([^/\s#?]+\/[^/\s#?.]+?)(?:\.git)?(?:[/?#]|$)/i); return (m ? m[1] : String(s || '')).trim().toLowerCase(); };

async function scanEnvDir(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w47-env-'));
  try {
    for (const [rel, content] of Object.entries(files)) { const f = path.join(dir, rel); fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, content); }
    const res = new TestResult('envVars');
    await new EnvVarsModule().run(res, { projectRoot: dir });
    return res.checks.filter((c) => c.passed === false && c.severity === 'error' && ruleIdentity(c) === 'env-vars:client-exposed');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('Wave 47 (P2.1au / GT-F.322) — env-vars:client-exposed & taint:sql-query standing + FP fixes', () => {
  it('promotes env-vars:client-exposed and taint:sql-query to proven standing with synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website/app/data/rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib/rule-standing.json'), 'utf8'), webRaw);
    for (const ruleId of ['env-vars:client-exposed', 'taint:sql-query']) {
      const e = JSON.parse(webRaw).rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing bar failed`);
    }
  });
  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls, and pinned SHAs', () => {
    const verdictsDoc = readJson('reliability-corpus/verdicts/p2-1au-real-world-oss-2026-12-05.json'), proofDoc = readJson('docs/proofs/p2-1au-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus/holdout/list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus/real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2); assert.deepEqual(verdictsDoc.apply, ['env-vars:client-exposed', 'taint:sql-query']);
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
    assert.ok(proofDoc.negativeControls?.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0 && Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `bad repo: ${r.slug}`);
  });

  it('env-vars:client-exposed control pair: flags server secrets (incl. vendor-prefixed secrets) while keeping publishable keys quiet', async () => {
    const safe = await scanEnvDir({ 'src/pub.ts': 'export const c = [process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY, process.env.NEXT_PUBLIC_FIREBASE_API_KEY, process.env.NEXT_PUBLIC_FIREBASE_DATABASE_URL, process.env.NEXT_PUBLIC_POSTHOG_KEY, process.env.NEXT_PUBLIC_RECAPTCHA_SITE_KEY, process.env.NEXT_PUBLIC_TURNSTILE_SITE_KEY, process.env.NEXT_PUBLIC_PUSHER_APP_KEY, process.env.NEXT_PUBLIC_S3_BUCKET, process.env.NEXT_PUBLIC_DB_HOST, process.env.NEXT_PUBLIC_PASSWORD_MIN_LENGTH, process.env.NEXT_PUBLIC_CLERK_PUBLISHABLE_KEY, process.env.NEXT_PUBLIC_MAPBOX_TOKEN, process.env.NEXT_PUBLIC_GOOGLE_MAPS_API_KEY, import.meta.env.VITE_API_URL];\n' });
    assert.deepEqual(safe, []);
    const leakKeys = ['process.env.NEXT_PUBLIC_OPENAI_API_KEY', 'process.env.NEXT_PUBLIC_SUPABASE_SERVICE_ROLE_KEY', 'import.meta.env.VITE_JWT_SECRET', 'process.env.NEXT_PUBLIC_RECAPTCHA_SECRET_KEY', 'process.env.NEXT_PUBLIC_TURNSTILE_SECRET_KEY', 'process.env.NEXT_PUBLIC_S3_BUCKET_SECRET_ACCESS_KEY', 'process.env.NEXT_PUBLIC_DB_HOST_PASSWORD', 'process.env.NEXT_PUBLIC_PUSHER_SECRET', 'process.env.NEXT_PUBLIC_HCAPTCHA_SECRET_KEY', 'import.meta.env.VITE_POSTHOG_SECRET_KEY', 'process.env.NEXT_PUBLIC_SENTRY_WEBHOOK_SECRET', 'process.env.NEXT_PUBLIC_SANITY_API_SECRET'];
    const vuln = await scanEnvDir({ 'src/leak.ts': leakKeys.map((k, i) => `export const v${i} = ${k};`).join('\n') + '\n' });
    assert.equal(vuln.length, leakKeys.length);
  });

  it('taint:sql-query control pair: stays quiet on parameterized SQL configs while catching interpolated SQL & object taint laundering', () => {
    const sqlCount = (code, f) => analyzeJsTaint(code, f).findings.filter((x) => x.sink === 'sql-query').length;
    for (const safe of ['function h(req, pool) { return pool.query({ text: "SELECT * FROM users WHERE id = $1", values: [req.params.id] }); }', 'function h(req, pool) { const q = { text: "SELECT * FROM users WHERE id = $1", values: [req.params.id] }; return pool.query(q); }']) assert.equal(sqlCount(safe, 'safe.js'), 0);
    for (const vuln of ['function h(req, pool) { return pool.query({ text: `SELECT * FROM users WHERE id = ${req.params.id}`, values: [] }); }', 'function h(req, pool) { const obj = { text: "static", values: req.params.id }; return pool.query("SELECT * FROM users WHERE id = " + obj.values); }', 'function h(req, pool) { const obj = { text: "static", values: req.params.id }; const { values } = obj; return pool.query("SELECT * FROM users WHERE id = " + values); }', 'function h(req, pool) { const q = { text: "SELECT * FROM users WHERE id = $1", values: [req.params.id] }; q.text = "SELECT * FROM users WHERE id = " + req.params.id; return pool.query(q); }']) assert.equal(sqlCount(vuln, 'vuln.js'), 1);
  });

  it('cfg-taint literal-allowlist & indexOf exit guards clear static allowlists while rejecting reversed comparisons & untrusted receivers', () => {
    const shCount = (body, f) => analyzeJsTaint(`const { exec } = require("child_process"); ${body}`, f).findings.filter((x) => x.sink === 'shell-exec').length;
    for (const safe of ['function h(req, res) { const s = req.params.s; if (s !== "hubs" && s !== "spoke") return res.status(400).end(); exec("svc " + s); }', 'function h(req) { const n = req.params.n; if (n !== 1) return; exec("svc " + n); }', 'const OK = ["a","b"]; function h(req) { const s = req.params.s; if (OK.indexOf(s) === -1) return; exec("svc " + s); }', 'const OK = ["a","b"]; function h(req) { const s = req.params.s; if (OK.indexOf(s) < 0) return; exec("svc " + s); }', 'const OK = ["a","b"]; function h(req) { const s = req.params.s; if (0 > OK.indexOf(s)) return; exec("svc " + s); }', 'function h(req) { const s = req.params.s; if (["a","b"].indexOf(s) === -1) return; exec("svc " + s); }']) assert.equal(shCount(safe, 's.js'), 0);
    for (const vuln of ['function h(req) { exec("svc " + req.params.s); }', 'function h(req) { const n = req.params.n; if (n != 1) return; exec("svc " + n); }', 'const BLOCKLIST = ["bad","evil"]; function h(req) { const s = req.params.s; if (0 < BLOCKLIST.indexOf(s)) return; exec("svc " + s); }', 'const BLOCKLIST = ["bad","evil"]; function h(req) { const s = req.params.s; if (BLOCKLIST.indexOf(s) > 0) return; exec("svc " + s); }', 'function h(req) { const s = req.params.s; if (req.body.allowed.indexOf(s) === -1) return; exec("svc " + s); }', 'function h(req) { const str = "abc"; const s = req.params.s; if (str.indexOf(s) === -1) return; exec("svc " + s); }', 'function h(req) { const ok = ["a","b"]; ok.push(req.body.x); const s = req.params.s; if (ok.indexOf(s) === -1) return; exec("svc " + s); }']) assert.equal(shCount(vuln, 'v.js'), 1);
  });

  it('html:unclosed ignores <body> inside HTML comments/scripts while still catching genuinely unclosed tags', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w47-html-'));
    try {
      const ok = path.join(dir, 'ok.html'), bad = path.join(dir, 'bad.html');
      fs.writeFileSync(ok, '<!DOCTYPE html><html><head></head><body><!-- scripts go into the <body> tag --><script>const s = "<body>";</script></body></html>');
      fs.writeFileSync(bad, '<!DOCTYPE html><html><head></head><body><div>oops</div></html>');
      const r1 = new TestResult('syntax'), r2 = new TestResult('syntax');
      new SyntaxModule()._checkHtmlSyntax(ok, r1, dir); new SyntaxModule()._checkHtmlSyntax(bad, r2, dir);
      assert.deepEqual(r1.checks.filter((c) => c.passed === false && c.name.startsWith('html:unclosed')), []);
      assert.equal(r2.checks.filter((c) => c.passed === false && c.name.startsWith('html:unclosed:body')).length, 1);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});
