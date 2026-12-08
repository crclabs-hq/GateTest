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
const row = (seed, o = {}) => ({ findingId: fid(seed), ruleId: 'lint:noisy-style', tenant: 'org-1', host: 'github', repository: 'org-1/svc', mergeSha: SHA, label: 'fp', evidence: 'gatetestignore', trusted: true, ...o });
const runCli = (script, args, envExtra = {}) => {
  const env = { ...process.env, ...envExtra };
  if (!Object.prototype.hasOwnProperty.call(envExtra, 'DATABASE_URL')) delete env.DATABASE_URL;
  return spawnSync(process.execPath, [script, ...args], { encoding: 'utf8', env, timeout: 20000 });
};

describe('ADR-025 Stage 3 shadow precision aggregator & FP class queue', () => {
  let tmpDir; let standingFile; let standingRaw;
  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-f223-stage3-'));
    standingFile = path.join(tmpDir, 'standing.json');
    standingRaw = JSON.stringify({ schemaVersion: 1, counts: { proven: 2, unproven: 2, total: 4 }, rules: [
      { ruleId: 'lint:noisy-style', module: 'quality', standing: 'proven' }, { ruleId: 'sql:drop-table', module: 'sqlSafety', standing: 'proven' },
      { ruleId: 'quality:unproven-50tp', module: 'quality', standing: 'unproven' }, { ruleId: 'quality:unproven-80tp', module: 'quality', standing: 'unproven' },
    ] }, null, 2);
    fs.writeFileSync(standingFile, standingRaw);
  });
  after(() => { if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true }); });

  it('enforces mixed-case K-cap, weighted floors, zero-weight exclusion, and all 8 protected IDs without moduleId', () => {
    const multiOrg = (ruleId, n, o = {}) => Array.from({ length: n }, (_, i) => row(`${ruleId}-${i}`, { ruleId, tenant: `org-${i % 6}`, repository: `org-${i % 6}/repo`, ...o }));
    const protectedIds = ['sqli:concat', 'secrets:aws-key', 'supply-chain:malicious-postinstall', 'xss:dom-sink', 'dependencies:bad-pkg', 'sbom:missing-hash', 'crossFileTaint', 'promptSafety'];
    const kcapMixed = Array.from({ length: 12 }, (_, i) => row(`kcap-${i}`, { ruleId: 'lint:kcap', tenant: 'attacker', repository: i % 2 === 0 ? 'Attacker/Flood' : 'attacker/flood' }));
    const inFile = path.join(tmpDir, 'control-pair.json');
    fs.writeFileSync(inFile, JSON.stringify({ rows: [
      ...kcapMixed, ...multiOrg('lint:noisy-style', 24), ...multiOrg('sql:drop-table', 24),
      ...multiOrg('lint:untrusted-low', 12, { evidence: 'inline-marker:secrets-ok', trusted: false }),
      ...multiOrg('lint:zero-weight', 24, { weight: 0 }), ...protectedIds.flatMap((id) => multiOrg(id, 24)),
    ] }));
    const pRes = runCli(PRECISION_CLI, ['--input', inFile, '--standing', standingFile, '--json']);
    assert.equal(pRes.status, 0, pRes.stderr);
    const p = JSON.parse(pRes.stdout);
    const byId = new Map(p.rules.map((r) => [r.ruleId, r]));
    assert.deepEqual([byId.get('lint:kcap').judgedN, byId.get('lint:kcap').cappedLabels, byId.get('lint:kcap').action], [5, 7, 'no_change']);
    assert.deepEqual([byId.get('lint:untrusted-low').effectiveN, byId.get('lint:untrusted-low').action], [3, 'no_change']);
    assert.deepEqual([byId.get('lint:zero-weight').effectiveN, byId.get('lint:zero-weight').action], [0, 'no_change']);
    assert.deepEqual(p.shadowDemotionCandidates.map((r) => r.ruleId), ['lint:noisy-style', 'sql:drop-table']);
    assert.deepEqual(p.humanReviewQueue.map((r) => r.ruleId), [...protectedIds].sort());
    for (const r of p.humanReviewQueue) assert.deepEqual([r.action, r.recommendedStanding], ['queue_human_review', null]);

    const qRes = runCli(QUEUE_CLI, ['--input', inFile, '--standing', standingFile, '--json']);
    assert.equal(qRes.status, 0, qRes.stderr);
    const qMap = new Map(JSON.parse(qRes.stdout).queue.map((i) => [i.ruleId, i]));
    assert.deepEqual([qMap.get('lint:kcap').fpCount, qMap.get('lint:kcap').distinctRepos, qMap.has('lint:zero-weight')], [5, 1, false]);
    assert.deepEqual([qMap.get('sql:drop-table').reviewLane, qMap.get('sql:drop-table').autoDemoteAllowed], ['control-pair-fix', true]);
    for (const id of protectedIds) assert.deepEqual([qMap.get(id).reviewLane, qMap.get(id).autoDemoteAllowed], ['human-review-required', false]);
    assert.equal(qRes.stdout.includes('attacker/flood'), false);
  });

  it('enforces demote-only, tp-beats-fp conflict resolution, trimmed org fallback, and shuffle determinism', () => {
    const tpRows = (ruleId, n) => Array.from({ length: n }, (_, i) => row(`${ruleId}-${i}`, { ruleId, orgId: '   ', tenant: `tporg-${Math.floor(i / 5)}`, repository: `tporg-${Math.floor(i / 5)}/app`, label: 'tp', evidence: 'fix-touched-line' }));
    const conflictId = fid('conflict-1');
    const rows = [...tpRows('quality:unproven-50tp', 50), ...tpRows('quality:unproven-80tp', 80), row('cf-tp', { findingId: conflictId, ruleId: 'lint:conflict', label: 'tp', evidence: 'fix-touched-line' }), row('cf-fp', { findingId: conflictId, ruleId: 'lint:conflict', label: 'fp', evidence: 'gatetestignore' })];
    const [f1, f2, o1, o2] = ['a.json', 'b.json', 'o1.json', 'o2.json'].map((n) => path.join(tmpDir, n));
    fs.writeFileSync(f1, JSON.stringify(rows)); fs.writeFileSync(f2, JSON.stringify([...rows].reverse()));
    for (const cli of [PRECISION_CLI, QUEUE_CLI]) {
      const [r1, r2] = [runCli(cli, ['--input', f1, '--standing', standingFile, '--out', o1]), runCli(cli, ['--input', f2, '--standing', standingFile, '--out', o2])];
      assert.deepEqual([r1.status, r2.status], [0, 0]);
      assert.equal(fs.readFileSync(o1, 'utf8'), fs.readFileSync(o2, 'utf8'));
    }
    const pRes = JSON.parse(runCli(PRECISION_CLI, ['--input', f1, '--standing', standingFile, '--json']).stdout);
    assert.equal(pRes.shadowDemotionCandidates.length, 0);
    for (const id of ['quality:unproven-50tp', 'quality:unproven-80tp']) assert.deepEqual([pRes.rules.find((x) => x.ruleId === id).action, pRes.rules.find((x) => x.ruleId === id).recommendedStanding], ['no_change', null]);
    const cf = pRes.rules.find((x) => x.ruleId === 'lint:conflict');
    assert.deepEqual([cf.tp, cf.fp, cf.weightedTp, cf.weightedFp, JSON.parse(fs.readFileSync(o1, 'utf8')).queue.some((i) => i.ruleId === 'lint:conflict')], [1, 0, 1, 0, false]);
    assert.equal(fs.readFileSync(standingFile, 'utf8'), standingRaw);
  });

  it('fails closed (exit 2) on symlink/dir out, free-text evidence, bad weight, unused queue flags, and bad inputs', () => {
    const [validFile, badEvFile, badWFile, symOut, symDir] = ['empty.json', 'badev.json', 'badw.json', 'sym-standing.json', 'sym-dir'].map((n) => path.join(tmpDir, n));
    fs.writeFileSync(validFile, '[]'); fs.writeFileSync(badEvFile, JSON.stringify([row('ev', { evidence: 'sk_live_secret_token' })]));
    fs.writeFileSync(badWFile, JSON.stringify([row('w', { weight: 5 })]));
    fs.symlinkSync(standingFile, symOut); fs.symlinkSync(path.dirname(standingFile), symDir);
    for (const [cli, args, expectedReason] of [
      [PRECISION_CLI, ['--input', path.join(tmpDir, 'nope.json')], null], [PRECISION_CLI, ['--input', validFile, '--bogus'], 'unknown_flag:--bogus'],
      [PRECISION_CLI, ['--input', validFile, '--window-days', '0'], 'invalid_windowDays'], [PRECISION_CLI, ['--from-db'], 'missing_database_url'],
      [PRECISION_CLI, ['--input', validFile, '--out', REAL_STANDING], 'refusing_to_modify_standing_ledger'],
      [PRECISION_CLI, ['--input', validFile, '--standing', standingFile, '--out', symOut], 'refusing_symlink_output'],
      [PRECISION_CLI, ['--input', validFile, '--standing', standingFile, '--out', path.join(symDir, 'standing.json')], 'refusing_to_modify_standing_ledger'],
      [PRECISION_CLI, ['--input', validFile, '--standing', standingFile, '--out', tmpDir], 'write_failed'],
      [PRECISION_CLI, ['--input', badEvFile, '--standing', standingFile], 'invalid_evidence'],
      [PRECISION_CLI, ['--input', badWFile, '--standing', standingFile], 'invalid_weight'],
      [QUEUE_CLI, ['--input', badEvFile, '--standing', standingFile], 'invalid_evidence'],
      [QUEUE_CLI, ['--input', validFile, '--min-sample', '5'], 'unknown_flag:--min-sample'],
      [QUEUE_CLI, ['--input', validFile, '--min-distinct-orgs', '3'], 'unknown_flag:--min-distinct-orgs'],
    ]) {
      const res = runCli(cli, args);
      assert.equal(res.status, 2, `${path.basename(cli)} ${args.join(' ')}`);
      const err = JSON.parse(res.stderr);
      assert.equal(err.status, 'not_checked');
      if (expectedReason) assert.equal(err.reason, expectedReason);
    }
    assert.equal(fs.readFileSync(standingFile, 'utf8'), standingRaw);
  });
});
