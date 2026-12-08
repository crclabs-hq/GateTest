'use strict';
// Control-pair tests for ADR-025 Stage 3 read-only shadow aggregator & FP class queue (GT-F.223).
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const [crypto, fs, os, path, { spawnSync }] = ['node:crypto', 'node:fs', 'node:os', 'node:path', 'node:child_process'].map(require);

const ROOT = path.resolve(__dirname, '..');
const [PRECISION_CLI, QUEUE_CLI] = ['generate-label-precision.js', 'generate-fp-class-queue.js'].map((f) => path.join(ROOT, 'scripts', f));
const REAL_STANDING = path.join(ROOT, 'website', 'app', 'data', 'rule-standing.json');
const SHA = 'b'.repeat(40);
const fid = (seed) => `f1_${crypto.createHash('sha256').update(String(seed)).digest('hex').slice(0, 32)}`;
const row = (seed, overrides = {}) => ({
  findingId: fid(seed), ruleId: 'lint:noisy-style', moduleId: 'quality',
  tenant: 'org-1', host: 'github', repository: 'org-1/svc', mergeSha: SHA, label: 'fp', evidence: 'gatetestignore', trusted: true, ...overrides,
});
function runCli(script, args, envExtra = {}) {
  const env = { ...process.env, ...envExtra };
  if (!Object.prototype.hasOwnProperty.call(envExtra, 'DATABASE_URL')) delete env.DATABASE_URL;
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 20000 });
}

describe('ADR-025 Stage 3 shadow precision aggregator & FP class queue', () => {
  let tmpDir; let standingFile; let standingRaw;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f223-stage3-'));
    standingFile = path.join(tmpDir, 'standing.json');
    standingRaw = JSON.stringify({
      schemaVersion: 1, counts: { proven: 2, warning: 2, unproven: 2, total: 6 },
      rules: [
        { ruleId: 'lint:noisy-style', module: 'quality', standing: 'proven' },
        { ruleId: 'lint:kcap-target', module: 'quality', standing: 'proven' },
        { ruleId: 'secrets:hardcoded-key', module: 'secrets', standing: 'warning' },
        { ruleId: 'security:sql-injection', module: 'liveSqlInjection', standing: 'warning' },
        { ruleId: 'quality:unproven-50tp', module: 'quality', standing: 'unproven' },
        { ruleId: 'quality:unproven-80tp', module: 'quality', standing: 'unproven' },
      ],
    }, null, 2);
    fs.writeFileSync(standingFile, standingRaw);
  });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('enforces K-cap, unprotected demotion vs protected human-review-only, and safe FP queue output', () => {
    const kcapRows = Array.from({ length: 12 }, (_, i) => row(`kcap-${i}`, { ruleId: 'lint:kcap-target', tenant: 'attacker', repository: 'attacker/flood' }));
    const multiOrg = (ruleId, moduleId, ev, trusted = true) => Array.from({ length: 12 }, (_, i) => {
      const org = `org-${i % 6}`;
      return row(`${ruleId}-${i}`, { ruleId, moduleId, tenant: org, repository: `${org}/repo`, evidence: ev, trusted });
    });
    const inFile = path.join(tmpDir, 'control-pair.json');
    fs.writeFileSync(inFile, JSON.stringify({ rows: [
      ...kcapRows, ...multiOrg('lint:noisy-style', 'quality', 'gatetestignore', true),
      ...multiOrg('secrets:hardcoded-key', 'secrets', 'inline-marker:secrets-ok', false),
      ...multiOrg('deps:supply-chain-typosquat', 'dependencies', 'gatetestignore', true),
      ...multiOrg('security:sql-injection', 'liveSqlInjection', 'error-ok', true),
    ] }));

    const pRes = runCli(PRECISION_CLI, ['--input', inFile, '--standing', standingFile, '--json']);
    assert.equal(pRes.status, 0, pRes.stderr);
    const p = JSON.parse(pRes.stdout);
    assert.deepEqual([p.mode, p.readOnly, p.demoteOnly, p.thresholds.maxPerRepo], ['shadow', true, true, 5]);
    const byId = new Map(p.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:kcap-target').judgedN, byId.get('lint:kcap-target').cappedLabels, byId.get('lint:kcap-target').action], [5, 7, 'no_change']);
    assert.deepEqual(p.shadowDemotionCandidates.map((r) => r.ruleId), ['lint:noisy-style']);
    assert.deepEqual(p.humanReviewQueue.map((r) => r.ruleId), ['deps:supply-chain-typosquat', 'secrets:hardcoded-key', 'security:sql-injection']);
    for (const r of p.humanReviewQueue) assert.deepEqual([r.action, r.recommendedStanding, ['secrets', 'supply-chain', 'injection'].includes(r.protectedFamily)], ['queue_human_review', null, true]);
    assert.deepEqual([byId.get('secrets:hardcoded-key').weightedFp, byId.get('secrets:hardcoded-key').untrustedLabels], [3, 12]);

    const qRes = runCli(QUEUE_CLI, ['--input', inFile, '--standing', standingFile, '--json', '--max-items', '10']);
    assert.equal(qRes.status, 0, qRes.stderr);
    const q = JSON.parse(qRes.stdout);
    assert.equal(q.humanReviewRequired, 3);
    const [secItem, lintItem] = ['secrets:hardcoded-key', 'lint:noisy-style'].map((id) => q.queue.find((i) => i.ruleId === id));
    assert.deepEqual([secItem.reviewLane, secItem.autoDemoteAllowed, secItem.weightedFp], ['human-review-required', false, 3]);
    assert.deepEqual([lintItem.reviewLane, lintItem.autoDemoteAllowed], ['control-pair-fix', true]);
    assert.deepEqual([qRes.stdout.includes('attacker/flood'), qRes.stdout.includes('org-0/repo')], [false, false]);
  });

  it('never promotes unproven rules even with 50 or 80 TP labels and never edits standing ledger', () => {
    const tpRows = (ruleId, n) => Array.from({ length: n }, (_, i) => {
      const org = `tporg-${Math.floor(i / 5)}`;
      return row(`${ruleId}-${i}`, { ruleId, tenant: org, repository: `${org}/app`, label: 'tp', evidence: 'fix-touched-line' });
    });
    const inFile = path.join(tmpDir, 'demote-only.json');
    fs.writeFileSync(inFile, JSON.stringify([...tpRows('quality:unproven-50tp', 50), ...tpRows('quality:unproven-80tp', 80)]));
    const res = runCli(PRECISION_CLI, ['--input', inFile, '--standing', standingFile, '--json']);
    assert.equal(res.status, 0, res.stderr);
    const report = JSON.parse(res.stdout);
    assert.equal(report.shadowDemotionCandidates.length, 0);
    for (const id of ['quality:unproven-50tp', 'quality:unproven-80tp']) {
      const r = report.rules.find((x) => x.ruleId === id);
      assert.deepEqual([r.currentStanding, r.action, r.recommendedStanding], ['unproven', 'no_change', null]);
    }
    assert.equal(fs.readFileSync(standingFile, 'utf8'), standingRaw);
  });

  it('produces byte-identical JSON output when input label order is shuffled', () => {
    const base = [
      ...Array.from({ length: 8 }, (_, i) => row(`m-${i}`, { ruleId: 'lint:noisy-style', tenant: 'org-a', repository: 'org-a/r', label: i % 2 === 0 ? 'tp' : 'fp', evidence: i % 2 === 0 ? 'fix-touched-line' : 'gatetestignore' })),
      ...Array.from({ length: 6 }, (_, i) => row(`s-${i}`, { ruleId: 'secrets:hardcoded-key', moduleId: 'secrets', tenant: `org-${i}`, repository: `org-${i}/r`, evidence: i % 2 === 0 ? 'error-ok' : 'inline-marker:secrets-ok' })),
    ];
    const shuffled = [...base].reverse().sort((a, b) => (a.findingId.slice(-4) > b.findingId.slice(-4) ? -1 : 1));
    const [f1, f2, out1, out2] = ['a.json', 'b.json', 'o1.json', 'o2.json'].map((n) => path.join(tmpDir, n));
    fs.writeFileSync(f1, JSON.stringify(base)); fs.writeFileSync(f2, JSON.stringify(shuffled));
    for (const cli of [PRECISION_CLI, QUEUE_CLI]) {
      const [r1, r2] = [runCli(cli, ['--input', f1, '--standing', standingFile, '--out', out1]), runCli(cli, ['--input', f2, '--standing', standingFile, '--out', out2])];
      assert.deepEqual([r1.status, r2.status], [0, 0]);
      assert.equal(fs.readFileSync(out1, 'utf8'), fs.readFileSync(out2, 'utf8'));
    }
  });

  it('exits 2 NOT CHECKED on missing input, bad flags/window, unset DB URL, or standing overwrite', () => {
    const validFile = path.join(tmpDir, 'empty.json');
    fs.writeFileSync(validFile, '[]');
    for (const [cli, args] of [
      [PRECISION_CLI, ['--input', path.join(tmpDir, 'nope.json')]], [PRECISION_CLI, ['--input', validFile, '--bogus']],
      [PRECISION_CLI, ['--input', validFile, '--window-days', '0']], [PRECISION_CLI, ['--input', validFile, '--window-days', '400']],
      [PRECISION_CLI, ['--input', validFile, '--window-days', 'abc']], [PRECISION_CLI, ['--from-db']],
      [PRECISION_CLI, ['--input', validFile, '--out', REAL_STANDING]], [QUEUE_CLI, ['--input', validFile, '--min-fp-count', '0']], [QUEUE_CLI, ['--from-db']],
    ]) {
      const res = runCli(cli, args);
      assert.equal(res.status, 2, `${path.basename(cli)} ${args.join(' ')}`);
      assert.equal(JSON.parse(res.stderr).status, 'not_checked');
    }
  });
});
