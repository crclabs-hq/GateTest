'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs'); const path = require('node:path'); const os = require('node:os');
const ROOT = path.join(__dirname, '..');
const GoModule = require('../src/modules/go-lang');
const RustModule = require('../src/modules/rust-lang');
const { ruleIdentity } = require('../src/core/rule-identity');
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();
async function scan(Mod, relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w28-'));
  try {
    const abs = path.join(dir, relPath); fs.mkdirSync(path.dirname(abs), { recursive: true }); fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1ab Wave 28 — Go & Rust rule standing promotion and real-world FP fixes', () => {
  it('promotes go:sql-sprintf and rust:sql-format to proven with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const ruleId of ['go:sql-sprintf', 'rust:sql-format']) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, ruleId);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), pinned SHAs, and >= 10 negative controls', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ab-real-world-oss-2026-12-05.json'), 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'docs', 'proofs', 'p2-1ab-real-world-oss-2026-12-05.json'), 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['go:sql-sprintf', 'rust:sql-format']);
    const tpPer = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPer.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo cap exceeded: ${v.rule} @ ${v.repo}`);
        tpPer.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(proofDoc.repositories.length >= 80 && proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    assert.equal(proofDoc.negativeControlRepos.length, proofDoc.negativeControls.cleanRepos);
    for (const r of [...proofDoc.repositories, ...proofDoc.negativeControlRepos]) {
      assert.ok(/^https:\/\/github\.com\/[^/]+\/[^/]+$/.test(r.url) && /^[0-9a-f]{40}$/.test(r.sha), r.slug);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)) && !rwSet.has(normSlug(r.url || r.slug)), r.slug);
    }
  });

  it('go:sql-sprintf stays quiet on safe idioms and flags SQLi including mixed const + tainted args', async () => {
    const safe = await scan(GoModule, 'db.go', 'package db\nconst cols = "id, name"\nfunc f(tbl string, n int) {\n\tq1 := fmt.Sprintf(`DELETE FROM %s a USING %s b\n\t\tWHERE a.id = b.id AND b.uid = $1`, tbl, tbl)\n\tph := make([]string, n); ph[0] = "?"\n\tq2 := fmt.Sprintf("INSERT INTO %s VALUES (%s)", tbl, strings.Join(ph, ", "))\n\tq3 := fmt.Sprintf("SELECT %s FROM users", cols)\n\tq4 := fmt.Sprintf("SELECT * FROM %s", quoteIdent(tbl))\n\t_, _, _, _ = q1, q2, q3, q4\n}\n');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'go:sql-sprintf'), []);
    const vuln = await scan(GoModule, 'bad.go', 'package db\nconst safeCol = "id"\nfunc f(r *http.Request, name string) {\n\t_ = fmt.Sprintf("SELECT * FROM users WHERE name = \'%s\'", name)\n\t_ = fmt.Sprintf("DELETE FROM %s WHERE id = $1", r.FormValue("t"))\n\t_ = fmt.Sprintf("SELECT %s FROM users WHERE name = \'%s\'", safeCol, r.FormValue("u"))\n}\n');
    assert.equal(vuln.filter((h) => h.ruleId === 'go:sql-sprintf').length, 3);
  });

  it('rust:sql-format, rust:unimplemented, and Cargo benches/tests.rs honor safe idioms and catch mixed-const/regex-brace SQLi', async () => {
    const safe = await scan(RustModule, 'src/db.rs', 'const COLS: &str = "id, name";\nfn f(tbl: &str, ids: &[i64]) {\n  let _ = format!("DELETE FROM {tbl} WHERE id = $1");\n  let _ = format!("SELECT {COLS} FROM users");\n  let ph: Vec<String> = ids.iter().map(|_| "?".to_string()).collect();\n  let _ = format!("DELETE FROM t WHERE id IN ({})", ph.join(", "));\n  let _ = format!("SELECT * FROM \\"{}\\"", tbl.replace(\'"\', "\\"\\""));\n  unimplemented!("Array is not supported in MySQL");\n}\n');
    assert.deepEqual(safe.filter((h) => h.ruleId === 'rust:sql-format' || h.ruleId === 'rust:unimplemented'), []);
    const bench = await scan(RustModule, 'benches/kv.rs', 'fn b(k: &str) { let _ = format!("SELECT * FROM kv WHERE k = \'{k}\'"); }\n');
    assert.equal(bench.filter((h) => h.ruleId === 'rust:sql-format' && h.severity === 'error').length, 0);
    const vuln = await scan(RustModule, 'src/contest.rs', 'const STATUS: &str = "active";\nfn f(req: Req, name: &str, x: &str) {\n  let _ = format!("SELECT * FROM users WHERE name = \'{name}\'");\n  let _ = format!("DELETE FROM {} WHERE id = $1", req.table);\n  let _ = format!("SELECT * FROM users WHERE status = \'{}\' AND name = \'{}\'", STATUS, req.name);\n  let _ = format!("SELECT * FROM t WHERE col ~ \'{[a-z}\' AND id = {}", x);\n  unimplemented!("not yet implemented");\n}\n');
    assert.equal(vuln.filter((h) => h.ruleId === 'rust:sql-format' && h.severity === 'error').length, 4);
    assert.equal(vuln.filter((h) => h.ruleId === 'rust:unimplemented' && h.severity === 'error').length, 1);
  });
});
