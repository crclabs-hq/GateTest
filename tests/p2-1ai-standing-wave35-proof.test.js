'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const RaceConditionModule = require('../src/modules/race-condition');
const ResourceLeakModule = require('../src/modules/resource-leak');
const { ruleIdentity } = require('../src/core/rule-identity');

const ROOT = path.join(__dirname, '..');
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanWith(Mod, relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w35-'));
  try {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed && c.severity === 'error').map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1ai Wave 35 — fs-toctou and setinterval FP hardening and 165-repo audit (honestly held)', () => {
  it('records p2-1ai real-world evidence in rule-standing.json while holding fs-toctou and setinterval honestly and keeping lib/rule-standing.json synced', () => {
    const webRaw = fs.readFileSync(path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json'), 'utf8');
    assert.equal(fs.readFileSync(path.join(ROOT, 'lib', 'rule-standing.json'), 'utf8'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    const fsEntry = ledger.rules.find((r) => r.ruleId === 'race-condition:fs-toctou');
    assert.ok(fsEntry && fsEntry.standing === 'unproven', 'race-condition:fs-toctou expected held at unproven');
    assert.ok((fsEntry.judged || []).some((x) => x.source === 'p2-1ai-real-world-oss-2026-12-05' && x.n >= 157), 'race-condition:fs-toctou missing p2-1ai evidence');
    assert.ok(fsEntry.distinctRepos >= 94 && fsEntry.held && fsEntry.held.evidence && fsEntry.held.evidence.n >= 157, 'race-condition:fs-toctou held evidence/repo count missing');

    // resource-leak:setinterval is opted into holdout-w49-2026-11-30 (1 unseen FP) while p2-1ai has apply=[],
    // so the ledger honestly preserves the holdout-w49 verdict and holds the rule unproven while p2-1ai keeps its 99+ verdicts.
    const siEntry = ledger.rules.find((r) => r.ruleId === 'resource-leak:setinterval');
    assert.ok(siEntry && siEntry.standing === 'unproven', 'resource-leak:setinterval expected held at unproven');
    assert.ok((siEntry.judged || []).some((x) => x.source === 'holdout-w49-2026-11-30' && x.falsePositive >= 1), 'resource-leak:setinterval must preserve holdout-w49 unseen FP');
    assert.ok(siEntry.held && siEntry.held.evidence && siEntry.held.evidence.fp >= 1, 'resource-leak:setinterval held evidence must preserve holdout FP');
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ai-real-world-oss-2026-12-05.json'), 'utf8'));
    const siVerdicts = (verdictsDoc.verdicts || []).filter((v) => v.rule === 'resource-leak:setinterval');
    assert.ok(siVerdicts.length >= 99 && new Set(siVerdicts.map((v) => normSlug(v.repo))).size >= 70, 'p2-1ai resource-leak:setinterval real-world audit count missing');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), separate url/sha lines, pinned 40-hex SHAs, and honest hold', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1ai-real-world-oss-2026-12-05.json'), 'utf8'));
    const proofRaw = fs.readFileSync(path.join(ROOT, 'docs', 'proofs', 'p2-1ai-real-world-oss-2026-12-05.json'), 'utf8');
    const proofDoc = JSON.parse(proofRaw);
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json'), 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(path.join(ROOT, 'reliability-corpus', 'real-world.json'), 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, []);
    assert.deepEqual(proofDoc.rulesPromoted, {});
    const heldIds = new Set((proofDoc.rulesHonestlyHeld || []).map((r) => r.ruleId));
    assert.ok(heldIds.has('race-condition:fs-toctou') && heldIds.has('resource-leak:setinterval'));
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
    assert.equal(proofRaw.split(/\r?\n/).filter((l) => l.includes('"url"') && l.includes('"sha"')).length, 0, 'url and sha must be on separate lines');
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `bad/overlapping proof repo: ${r.slug}`);
    }
  });

  it('race-condition:fs-toctou stays quiet across function boundaries, read-only open/O_RDONLY, and child paths while flagging real TOCTOU', async () => {
    const safe = await scanWith(RaceConditionModule, 'src/safe.js', [
      'export function readItem(id) { const f = path.join(dir, id); if (!fs.existsSync(f)) return null; return fs.readFileSync(f); }',
      'export function dropItem(id) { const f = path.join(dir, id); fs.unlinkSync(f); }',
      'const pending = (p) => fs.existsSync(p);',
      'function withdraw(p) { fs.unlinkSync(p); }',
      'function tail(p) { const st = fs.statSync(p); const fd = fs.openSync(p, "r"); const fd2 = fs.openSync(p, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW); return [st, fd, fd2]; }',
      'function pruneDir(d, name) { if (!fs.existsSync(d)) return; fs.rmSync(path.join(d, name), { force: true }); }',
    ].join('\n'));
    assert.deepEqual(safe.filter((h) => h.ruleId === 'race-condition:fs-toctou'), []);
    const vuln = await scanWith(RaceConditionModule, 'src/vuln.js', [
      'function rm(p) { if (fs.existsSync(p)) fs.unlinkSync(p); }',
      'function openW(p) { const st = fs.statSync(p); if (st.isFile()) return fs.openSync(p, "w"); }',
      'function lstatRm(p) { let st; try { st = fs.lstatSync(p); } catch { return; } if (st.isFile()) fs.unlinkSync(p); }',
      'function rmFound(arr, id) { const f = arr.find(x => x.id === id); if (fs.existsSync(f)) {\n  fs.unlinkSync(f);\n} }',
      'function rmIfActive(arr, f) { if (arr.some(x => x.active) && fs.existsSync(f)) {\n  fs.unlinkSync(f);\n} }',
    ].join('\n'));
    assert.equal(vuln.filter((h) => h.ruleId === 'race-condition:fs-toctou').length, 5);
  });

  it('resource-leak:setinterval stays quiet on returned handles, method decls, ternaries, and keep-alive holds while flagging bare leaks', async () => {
    const safe = await scanWith(ResourceLeakModule, 'src/safe.ts', [
      'export function schedule(fn, ms) { return setInterval(fn, ms); }',
      'export const mk = (fn, ms) => setInterval(fn, ms);',
      'const sched = { setInterval(cb, ms) { return setInterval(cb, ms); } };',
      'function watch(active, fn) { const t = active ? setInterval(fn, 1000) : null; if (t) clearInterval(t); }',
      'function watchWin(active, fn) {\n  const t = active\n    ? window.setInterval(fn, 1500)\n    : null;\n  return () => { if (t) window.clearInterval(t); };\n}',
      'function hold() { setInterval(() => {}, 0x7fffffff); }',
    ].join('\n'));
    assert.deepEqual(safe.filter((h) => h.ruleId === 'resource-leak:setinterval'), []);
    const vuln = await scanWith(ResourceLeakModule, 'src/vuln.ts', [
      'export function arm(fn) { setInterval(fn, 5000); }',
      'export function poll(fn) { window.setInterval(() => fn(), 2000); }',
      'export function guardedEq(ready, poll) { ready === true && setInterval(poll, 1000); }',
      'export function guardedGte(a, b, poll) { a >= b && setInterval(poll, 1000); }',
      'export function guardedArrow(arr, poll) { arr.some(x => x.ok) && setInterval(poll, 1000); }',
    ].join('\n'));
    assert.equal(vuln.filter((h) => h.ruleId === 'resource-leak:setinterval').length, 5);
  });
});
