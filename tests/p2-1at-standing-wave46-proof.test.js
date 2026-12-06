'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');

const ROOT = path.join(__dirname, '..');
const LEDGER_PATH = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const LIB_LEDGER_PATH = path.join(ROOT, 'lib', 'rule-standing.json');
const VERDICTS_PATH = path.join(ROOT, 'reliability-corpus', 'verdicts', 'p2-1at-real-world-oss-2026-12-05.json');
const PROOF_PATH = path.join(ROOT, 'docs', 'proofs', 'p2-1at-real-world-oss-2026-12-05.json');
const HOLDOUT_PATH = path.join(ROOT, 'reliability-corpus', 'holdout', 'list.json');
const REAL_WORLD_PATH = path.join(ROOT, 'reliability-corpus', 'real-world.json');
const KotlinModule = require('../src/modules/kotlin');
const SwiftModule = require('../src/modules/swift');
const { ruleIdentity } = require('../src/core/rule-identity');
const normSlug = (s) => String(s || '').replace(/^https?:\/\/github\.com\//i, '').replace(/\.git$/i, '').replace(/\/+$/, '').toLowerCase();

async function scanFile(Mod, relPath, content) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-w46-'));
  try {
    const abs = path.join(dir, relPath);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new Mod().run(result, { projectRoot: dir });
    return result.checks.filter((c) => !c.passed).map((c) => ({ ...c, ruleId: ruleIdentity(c) }));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
}

describe('P2.1at Wave 46 — Kotlin & Swift rule standing promotion and real-world FP fixes', () => {
  it('promotes kotlin:todo-call and swift:force-try to proven standing with WLB >= 0.95 and synced lib ledger', () => {
    const webRaw = fs.readFileSync(LEDGER_PATH, 'utf8');
    assert.equal(fs.readFileSync(LIB_LEDGER_PATH, 'utf8'), webRaw);
    const ledger = JSON.parse(webRaw);
    for (const ruleId of ['kotlin:todo-call', 'swift:force-try']) {
      const e = ledger.rules.find((r) => r.ruleId === ruleId);
      assert.ok(e && e.standing === 'proven' && e.controlPair === true && e.n >= 73 && e.lowerBound >= 0.95 && e.fp / e.n <= 0.05, `${ruleId} standing failed`);
    }
  });

  it('enforces zero holdout/real-world overlap, <= 2 TP per (rule, repo), negative controls >= 10, and pinned SHAs', () => {
    const verdictsDoc = JSON.parse(fs.readFileSync(VERDICTS_PATH, 'utf8'));
    const proofDoc = JSON.parse(fs.readFileSync(PROOF_PATH, 'utf8'));
    const holdoutSet = new Set((JSON.parse(fs.readFileSync(HOLDOUT_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r)));
    const rwSet = new Set((JSON.parse(fs.readFileSync(REAL_WORLD_PATH, 'utf8')).repos || []).map((r) => normSlug(r.url || r.repo || r.name)));
    assert.equal(verdictsDoc.schemaVersion, 2);
    assert.deepEqual(verdictsDoc.apply, ['kotlin:todo-call', 'swift:force-try']);
    const tpPerRuleRepo = new Map();
    for (const v of verdictsDoc.verdicts) {
      const slug = normSlug(v.repo);
      assert.ok(!holdoutSet.has(slug) && !rwSet.has(slug), `overlap: ${v.repo}`);
      if (v.verdict === 'real' || v.verdict === 'acceptable') {
        const next = (tpPerRuleRepo.get(`${v.rule}\0${slug}`) || 0) + 1;
        assert.ok(next <= 2, `per-repo TP cap exceeded: ${v.rule} @ ${v.repo}`);
        tpPerRuleRepo.set(`${v.rule}\0${slug}`, next);
      }
    }
    assert.ok(proofDoc.negativeControls && proofDoc.negativeControls.cleanRepos >= 10 && proofDoc.negativeControls.falseBlocks === 0);
    assert.ok(Array.isArray(proofDoc.repositories) && proofDoc.repositories.length >= 100);
    for (const r of proofDoc.repositories) {
      assert.ok(/^[0-9a-f]{40}$/.test(r.sha) && !holdoutSet.has(normSlug(r.url || r.slug)), `invalid repo ${r.slug}`);
    }
  });

  // control-pair: kotlin:todo-call
  it('verifies kotlin:todo-call real-world FP fixes and positive controls', async () => {
    const ktSafe = 'enum class Screen(val a: String, val b: String) { TODO("Todo app", "screens/Todos.kt") }\nclass TODO(val name: String)\n@TODO("meta") fun f(x: Any) {\n  val m = ModelType.TODO("gpt")\n  if (x == 1) TODO("Unsupported Java type: $x (${x::class.java})")\n  if (x == 2) TODO(\n    """\n    Not supported in current implementation.\n    """\n  )\n}\n';
    assert.deepEqual((await scanFile(KotlinModule, 'src/main/kotlin/Safe.kt', ktSafe)).filter((h) => h.ruleId === 'kotlin:todo-call'), []);
    assert.equal((await scanFile(KotlinModule, 'shared/src/commonTest/kotlin/FakeSyncer.kt', 'fun f(): Int = TODO()\n')).find((h) => h.ruleId === 'kotlin:todo-call').severity, 'warning');
    const ktBad = await scanFile(KotlinModule, 'src/main/kotlin/Bad.kt', 'fun a(): Int = TODO()\nfun b(): Int = kotlin.TODO("Not yet implemented")\nfun c(): Int = TODO("implement this",)\nfun d(): Int = kotlin.TODO("implement this", )\n');
    assert.equal(ktBad.filter((h) => h.ruleId === 'kotlin:todo-call' && h.severity === 'error').length, 4);
  });

  // control-pair: swift:force-try
  it('verifies swift:force-try and swift:fatal-error real-world FP fixes and positive controls', async () => {
    const swSafe = 'let r1 = try! NSRegularExpression(pattern: #"\\S+"#)\nlet r2 = try! NSRegularExpression(\n  pattern: ##"^[0-9]+"## +\n  ##"$"##,\n  options: []\n)\nlet r3 = try! NSRegularExpression(pattern: NSRegularExpression.escapedPattern(for: q))\nlet r3b = try! NSRegularExpression(pattern: NSRegularExpression.escapedPattern(for: norm(q)), options: [])\nlet r4 = try! Regex("^[a-z]+$")\nlet d = try! NSDataDetector(types: NSTextCheckingResult.CheckingType.link.rawValue)\nclass V: UIView {\n  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }\n  @available(*, unavailable)\n  required init(coder: NSCoder) {\n    fatalError()\n  }\n}\n';
    assert.deepEqual((await scanFile(SwiftModule, 'Sources/App/Safe.swift', swSafe)).filter((h) => h.ruleId === 'swift:force-try' || h.ruleId === 'swift:fatal-error'), []);
    assert.equal((await scanFile(SwiftModule, 'MyAppTests/Checks.swift', 'let d = try! Data(contentsOf: url)\n')).find((h) => h.ruleId === 'swift:force-try').severity, 'info');
    assert.equal((await scanFile(SwiftModule, 'Demo.playground/Contents.swift', 'let d = try! Data(contentsOf: url)\n')).find((h) => h.ruleId === 'swift:force-try').severity, 'info');
    const swBad = await scanFile(SwiftModule, 'Sources/App/Bad.swift', 'let d = try! Data(contentsOf: url)\nlet r = try! NSRegularExpression(pattern: userPattern)\nlet i = try! NSRegularExpression(pattern: #"\\#(addr)\\s+"#)\nlet e1 = try! NSRegularExpression(pattern: NSRegularExpression.escapedPattern(for: a) + userRegex)\nlet e2 = try! NSRegularExpression(pattern: NSRegularExpression.escapedPattern(for: a) + getRegex(b))\nlet e3 = try! NSRegularExpression(\n  pattern: NSRegularExpression.escapedPattern(for: a)\n    + userRegex\n)\nfatalError("boom")\n');
    assert.equal(swBad.filter((h) => h.ruleId === 'swift:force-try' && h.severity === 'warning').length, 6);
    assert.equal(swBad.filter((h) => h.ruleId === 'swift:fatal-error' && h.severity === 'warning').length, 1);
  });
});
