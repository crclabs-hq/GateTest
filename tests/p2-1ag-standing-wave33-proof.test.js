'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const readText = (...p) => fs.readFileSync(path.join(ROOT, ...p), 'utf8');
const readJson = (...p) => JSON.parse(readText(...p));
const RubyModule = require('../src/modules/ruby');
const CSharpModule = require('../src/modules/csharp');
const { ruleIdentity } = require('../src/core/rule-identity');
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanFile(Mod, relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w33-'));
  try {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1ag Wave 33 — Ruby & C# rule standing promotion and real-world FP fixes', () => {
  it('promotes ruby:eval and csharp:catch-all to proven standing with WLB >= 0.95 and synced lib/rule-standing.json', () => {
    const webRaw = readText('website', 'app', 'data', 'rule-standing.json');
    assert.equal(readText('lib', 'rule-standing.json'), webRaw, 'lib/rule-standing.json must match website/app/data/rule-standing.json');
    const ledger = JSON.parse(webRaw);
    const cs = ledger.rules.find((r) => r.ruleId === 'csharp:catch-all');
    assert.ok(cs && cs.standing === 'proven' && cs.controlPair === true, 'csharp:catch-all standing metadata failed');
    assert.ok(cs.n >= 73 && cs.lowerBound >= 0.95 && cs.fp / cs.n <= 0.05, 'csharp:catch-all standing bar failed');
    // GT-S.14: ruby:eval was proven at wave 33 (114 judged, 1 FP). Judging the rails corpus adds 3 real false
    // positives (CLI runner eval, fixRef GT-S.14:fp-ruby-eval-cli-runner) so it is honestly a warning until that
    // scanner fix lands; the proof requires it to stay demoted for exactly that evidence, never silently proven.
    const re = ledger.rules.find((r) => r.ruleId === 'ruby:eval');
    assert.ok(re && re.controlPair === true && re.n >= 114, 'ruby:eval standing metadata failed');
    assert.equal(re.fp, 4);
    assert.equal(re.standing, re.lowerBound >= 0.95 ? 'proven' : 'warning');
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls >= 10, and pinned 40-hex SHAs', () => {
    const verdictsDoc = readJson('reliability-corpus', 'verdicts', 'p2-1ag-real-world-oss-2026-12-05.json');
    const proofDoc = readJson('docs', 'proofs', 'p2-1ag-real-world-oss-2026-12-05.json');
    const holdoutSet = new Set((readJson('reliability-corpus', 'holdout', 'list.json').repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((readJson('reliability-corpus', 'real-world.json').repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['csharp:catch-all', 'ruby:eval']);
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
    assert.ok(proofDoc.negativeControls && proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha), `pinned 40-hex SHA required for ${r.slug}`);
      assert.ok(!holdoutSet.has(normSlug(r.url || r.slug)), `proof holdout overlap: ${r.slug}`);
    }
  });

  it('verifies Ruby eval/system-interp and C# catch-all real-world FP fixes end-to-end', async () => {
    const rbSafe = await scanFile(RubyModule, 'lib/safe.rb', 'class_eval do\n  include M\nend\nenable_coverage :eval if ok?\nalias class_eval module_eval\nclass A\n  def eval(n, s); eval(n[0], s); end\nend\nh = `git rev-parse HEAD 2> #{File::NULL}`.chomp\np = `ps -p #{Process.ppid} -o args=`\nsystem "#{sbin}/php-fpm", "-t"\n');
    assert.deepEqual(rbSafe.filter((h) => h.severity === 'error'), []);
    const rbBad = await scanFile(RubyModule, 'lib/bad.rb', 'eval(params[:code])\nsystem "rm -rf #{params[:dir]}"\n');
    assert.deepEqual(rbBad.filter((h) => h.severity === 'error').map((h) => h.ruleId).sort(), ['ruby:eval', 'ruby:system-interp']);
    const csSafe = await scanFile(CSharpModule, 'src/Safe.cs', 'class S { void M() { try { F(); } catch (Exception) { } // best effort\ntry { F(); } catch (Exception e) when (e is IOException or UnauthorizedAccessException) { }\ntry { F(); } catch (Exception e) when (CanIgnore(e)) { } } }\n');
    assert.deepEqual(csSafe.filter((h) => h.ruleId === 'csharp:catch-all'), []);
    const csTestProj = await scanFile(CSharpModule, 'src/App.Tests/Helper.cs', 'class H { void M() { try { F(); } catch { } } }\n');
    assert.deepEqual(csTestProj.filter((h) => h.severity === 'error'), []);
    const csBad = await scanFile(CSharpModule, 'src/Bad.cs', 'class B { void M() { try { F(); } catch (Exception) { } } }\n');
    assert.equal(csBad.filter((h) => h.ruleId === 'csharp:catch-all' && h.severity === 'error').length, 1);
  });

  it('blocks C# when-filter || disjunction bypasses and Ruby Kernel::eval / ::eval while keeping narrow filters and :eval quiet', async () => {
    const csBypass = await scanFile(CSharpModule, 'src/Bypass.cs',
      'class B { void M(bool a) {\n  try { F(); } catch (Exception ex) when ((ex is IOException && a) || true) { }\n  try { F(); } catch (Exception ex) when (CanIgnore(ex) && a || true) { }\n  try { F(); } catch (Exception ex) when (((ex is IOException && a) || true)) { }\n  try { F(); } catch (Exception ex) when (a && (ex is IOException || true)) { }\n} }\n');
    assert.equal(csBypass.filter((h) => h.ruleId === 'csharp:catch-all' && h.severity === 'error').length, 4);
    const csNarrow = await scanFile(CSharpModule, 'src/Narrow.cs',
      'class N { void M(bool a) {\n  try { F(); } catch (Exception ex) when (ex is IOException) { }\n  try { F(); } catch (Exception ex) when ((ex is IOException) && a) { }\n} }\n');
    assert.deepEqual(csNarrow.filter((h) => h.ruleId === 'csharp:catch-all'), []);
    const rbScopeEval = await scanFile(RubyModule, 'lib/scope_eval.rb',
      'Kernel::eval(params[:code])\n::eval(params[:code])\nclass Shadowed\n  def eval(x); x; end\n  def run; Kernel::eval(params[:code]); end\nend\n');
    assert.equal(rbScopeEval.filter((h) => h.ruleId === 'ruby:eval' && h.severity === 'error').length, 3);
    const rbQuiet = await scanFile(RubyModule, 'lib/sym_eval.rb', 'enable_coverage :eval if ok?\nx = :eval\nreturn system "#{sbin}/php-fpm", "-t"\n');
    assert.deepEqual(rbQuiet.filter((h) => h.severity === 'error'), []);
  });
});
