'use strict';
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { extractDocDate, discoverSystemdUnits, checkLivingDocLag, checkDeadDocReferences, checkStaleDocs } = require('../src/core/stale-doc-checker');
const { loadRepoEnvVars } = require('../scripts/ops/stale-doc-check');
const REPO_ROOT = path.resolve(__dirname, '..');
const CLI_PATH = path.join(REPO_ROOT, 'scripts/ops/stale-doc-check.js');

const makeTempDir = (t, prefix) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
};
const writeRel = (root, rel, content) => { const full = path.join(root, rel); fs.mkdirSync(path.dirname(full), { recursive: true }); fs.writeFileSync(full, content, 'utf8'); };

function initGitRepo(dir, files, commitDateIso) {
  for (const [rel, content] of Object.entries(files)) writeRel(dir, rel, content);
  const env = { ...process.env, GIT_AUTHOR_NAME: 'GateTest', GIT_AUTHOR_EMAIL: 'test@gatetest.local', GIT_COMMITTER_NAME: 'GateTest', GIT_COMMITTER_EMAIL: 'test@gatetest.local', GIT_AUTHOR_DATE: `${commitDateIso}T12:00:00Z`, GIT_COMMITTER_DATE: `${commitDateIso}T12:00:00Z` };
  const run = (args) => execFileSync('git', ['-c', 'core.fsmonitor=false', ...args], { cwd: dir, env, stdio: ['ignore', 'pipe', 'pipe'] });
  run(['init', '-q']); run(['add', '.']); run(['commit', '-q', '-m', 'seed fixture']);
}

describe('GT-F.150 stale-doc checker — Control 1: date/STATUS lag positive vs quiet', () => {
  it('flags living doc dated 2026-10-01 vs code commit 2026-12-01 and stays quiet at 2026-12-04', (t) => {
    const dir = makeTempDir(t, 'gt-f150-lag-');
    writeRel(dir, 'docs/STALE.md', '# Service\nLast updated: 2026-10-01\nCovers `src/app.js`.\n');
    writeRel(dir, 'docs/FRESH.md', '# Service\nSTATUS (active, 2026-12-04)\nCovers `src/app.js`.\n');
    writeRel(dir, 'src/app.js', 'module.exports = {};\n');
    const stale = checkLivingDocLag({ root: dir, manifest: { docs: [{ path: 'docs/STALE.md', covers: ['src/app.js'] }] }, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(stale.status, 'found'); assert.equal(stale.checkedDocs, 1); assert.equal(stale.findings.length, 1);
    assert.equal(stale.findings[0].rule, 'stale-doc:date-lag'); assert.equal(stale.findings[0].docDate, '2026-10-01');
    assert.equal(stale.findings[0].newestCodeDate, '2026-12-01'); assert.deepEqual(stale.findings[0].laggingPaths, ['src/app.js']);
    const fresh = checkLivingDocLag({ root: dir, manifest: { docs: [{ path: 'docs/FRESH.md', covers: ['src/app.js'] }] }, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(fresh.status, 'passed'); assert.deepEqual(fresh.findings, []); assert.deepEqual(fresh.notChecked, []);
  });

  it('parses date headers, respects graceDays, and verifies real git commits via CLI', (t) => {
    assert.equal(extractDocDate('**Last updated:** 2026-11-15').date, '2026-11-15');
    assert.equal(extractDocDate('STATUS (verified 2026-11-16)').date, '2026-11-16');
    assert.equal(extractDocDate('Updated: 2026-11-17').date, '2026-11-17');
    const dir = makeTempDir(t, 'gt-f150-git-');
    initGitRepo(dir, {
      'src/service.js': 'module.exports = 1;\n',
      'docs/STALE.md': '# Service\nLast updated: 2026-10-01\nSee `src/service.js`.\n',
      'docs/FRESH.md': '# Service\nLast updated: 2026-12-04\nSee `src/service.js`.\n',
      'docs/LIVING-DOCS.json': JSON.stringify({ docs: [{ path: 'docs/FRESH.md', covers: ['src/service.js'] }] }),
    }, '2026-12-01');
    assert.equal(checkLivingDocLag({ root: dir, manifest: { docs: [{ path: 'docs/STALE.md', covers: ['src/service.js'] }] }, graceDays: 90, getNewestCommitDate: () => '2026-12-01' }).status, 'passed');
    const freshCli = spawnSync(process.execPath, [CLI_PATH, '--root', dir, '--json'], { encoding: 'utf8' });
    assert.equal(freshCli.status, 0, freshCli.stdout + freshCli.stderr); assert.equal(JSON.parse(freshCli.stdout).status, 'passed');
    writeRel(dir, 'docs/LIVING-DOCS.json', JSON.stringify({ docs: [{ path: 'docs/STALE.md', covers: ['src/service.js'] }] }));
    const staleCli = spawnSync(process.execPath, [CLI_PATH, '--root', dir], { encoding: 'utf8' });
    assert.equal(staleCli.status, 1, staleCli.stdout + staleCli.stderr);
    assert.match(staleCli.stdout, /STALE-DOC CHECK: FOUND/); assert.match(staleCli.stdout, /stale-doc:date-lag/);
  });
});

describe('GT-F.150 stale-doc checker — Control 2: dead references positive vs quiet', () => {
  it('fires all 4 dead-reference rules and stays quiet on valid refs, fences, retired-ok, and HISTORY.md', (t) => {
    const dir = makeTempDir(t, 'gt-f150-refs-');
    writeRel(dir, 'src/core/real-file.js', 'module.exports = {};\n');
    writeRel(dir, 'infra/systemd/gatetest-web.service', '[Service]\n');
    writeRel(dir, 'infra/systemd/gatetest-scan-job@.service', '[Service]\n');
    const opts = { root: dir, knownEnvVars: ['DATABASE_URL', 'SESSION_SECRET'], knownPorts: [3000, 5432] };
    const badDoc = ['# Runbook', 'Implemented in `src/core/nonexistent-old.js`.', 'Restart `gatetest-ghost.service` after deploy.', 'Requires `OLD_DEAD_VAR` in the unit env.', 'The worker binds `127.0.0.1:9999` on port 9999.'].join('\n');
    const bad = checkDeadDocReferences('docs/RUNBOOK.md', badDoc, opts);
    assert.deepEqual(bad.findings.map((f) => f.rule).sort(), ['stale-doc:deleted-env-var', 'stale-doc:deleted-file', 'stale-doc:deleted-systemd-unit', 'stale-doc:stale-port']);
    assert.equal(bad.findings.find((f) => f.rule === 'stale-doc:deleted-file').line, 2);
    assert.equal(bad.findings.find((f) => f.rule === 'stale-doc:deleted-systemd-unit').reference, 'gatetest-ghost.service');
    assert.equal(bad.findings.find((f) => f.rule === 'stale-doc:deleted-env-var').reference, 'OLD_DEAD_VAR');
    assert.equal(bad.findings.find((f) => f.rule === 'stale-doc:stale-port').reference, '9999');
    const cleanDoc = [
      '# Runbook', 'Implemented in `src/core/real-file.js`.', 'Restart `gatetest-web.service` and `gatetest-scan-job@1.service`.',
      'Requires `DATABASE_URL` in the unit env.', 'Listens on `127.0.0.1:3000` and talks to Postgres on port 5432.',
      'Old `gatetest-ghost.service` `src/core/nonexistent-old.js` `OLD_DEAD_VAR` port 9999 <!-- retired-ok -->',
      '```bash', 'cat `src/core/nonexistent-old.js` `gatetest-ghost.service` `OLD_DEAD_VAR` `127.0.0.1:9999`', '```',
    ].join('\n');
    assert.deepEqual(checkDeadDocReferences('docs/RUNBOOK.md', cleanDoc, opts).findings, []);
    assert.deepEqual(checkDeadDocReferences('docs/HISTORY.md', badDoc, opts).findings, []);
  });
});

describe('GT-F.150 stale-doc checker — Control 3: three-state honesty (NOT CHECKED)', () => {
  it('returns status not_checked with explicit reason when git history is missing or shallow', (t) => {
    const dir = makeTempDir(t, 'gt-f150-nogit-');
    writeRel(dir, 'src/core/mod.js', 'module.exports = {};\n');
    writeRel(dir, 'docs/GUIDE.md', '# Guide\nLast updated: 2026-12-04\nSee `src/core/mod.js`.\n');
    writeRel(dir, 'docs/LIVING-DOCS.json', JSON.stringify({ docs: [{ path: 'docs/GUIDE.md', covers: ['src/core/mod.js'] }] }));
    const direct = checkLivingDocLag({ root: dir });
    assert.equal(direct.status, 'not_checked'); assert.equal(direct.notChecked.length, 1); assert.match(direct.notChecked[0].reason, /git/i);
    const injected = checkStaleDocs({ root: dir, getNewestCommitDate: () => ({ status: 'not_checked', reason: 'shallow clone' }) });
    assert.equal(injected.status, 'not_checked'); assert.equal(injected.notChecked[0].reason, 'shallow clone');
    const cli = spawnSync(process.execPath, [CLI_PATH, '--root', dir], { encoding: 'utf8' });
    assert.equal(cli.status, 2, cli.stdout + cli.stderr); assert.match(cli.stdout, /STALE-DOC CHECK: NOT CHECKED/);
  });
});

describe('GT-F.150 stale-doc checker — Control 4: real repo smoke', () => {
  it('runs scripts/ops/stale-doc-check.js --json on REPO_ROOT and reports structured counts', () => {
    const res = spawnSync(process.execPath, [CLI_PATH, '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.ok([0, 1, 2].includes(res.status), `unexpected exit code ${res.status}: ${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.ok(['passed', 'found', 'not_checked'].includes(payload.status) && typeof payload.checkedDocs === 'number' && payload.checkedDocs > 0);
    assert.ok(Array.isArray(payload.findings) && Array.isArray(payload.notChecked));
    assert.equal(res.status, payload.status === 'passed' ? 0 : payload.status === 'found' ? 1 : 2);
    for (const f of payload.findings) assert.ok(typeof f.rule === 'string' && typeof f.doc === 'string' && typeof f.message === 'string');
  });

  it('passes cleanly on REPO_ROOT (exit 0) while still catching a planted retired env var', () => {
    const res = spawnSync(process.execPath, [CLI_PATH, '--json'], { cwd: REPO_ROOT, encoding: 'utf8' });
    assert.equal(res.status, 0, `expected exit 0 on REPO_ROOT, got ${res.status}:\n${res.stdout}${res.stderr}`);
    const payload = JSON.parse(res.stdout);
    assert.equal(payload.status, 'passed');
    assert.deepEqual(payload.findings, []);
    assert.deepEqual(payload.notChecked, []);
    const repoEnvVars = loadRepoEnvVars(REPO_ROOT);
    assert.ok(repoEnvVars instanceof Set && repoEnvVars.size > 0);
    const planted = checkDeadDocReferences('docs/ops/off-github.md', 'Set `RETIRED_GHOST_TOKEN_XYZ` before running.', { root: REPO_ROOT, knownEnvVars: repoEnvVars });
    assert.equal(planted.findings.length, 1);
    assert.equal(planted.findings[0].rule, 'stale-doc:deleted-env-var');
    assert.equal(planted.findings[0].reference, 'RETIRED_GHOST_TOKEN_XYZ');
  });
});

describe('GT-F.150 stale-doc checker — Control 6: CI merge-gate workflow wiring', () => {
  const requiredChecks = require('../scripts/ops/required-checks');
  const MERGE_GATE_SPEC = Object.values(requiredChecks).find((v) => v && typeof v === 'object' && v.workflow);
  const CI_PATH = path.join(REPO_ROOT, MERGE_GATE_SPEC.workflow);
  const loadYaml = (text) => {
    try { return require(path.join(REPO_ROOT, 'node_modules', 'js-yaml')).load(text); } catch { return require('js-yaml').load(text); } // error-ok — fallback resolution
  };
  function validateStaleDocLane(wf) {
    const issues = [];
    const steps = wf && wf.jobs && wf.jobs.gate && Array.isArray(wf.jobs.gate.steps) ? wf.jobs.gate.steps : null;
    if (!steps) return ['workflow missing jobs.gate.steps'];
    const fastFail = steps.find((s) => s && /Fast-fail static gate/.test(String(s.name || '')));
    if (!fastFail) return ['missing Fast-fail static gate step'];
    if (Object.prototype.hasOwnProperty.call(fastFail, 'continue-on-error')) issues.push('Fast-fail static gate sets continue-on-error');
    const match = String(fastFail.run || '').match(/--lane 'stale-doc(?:@\d+)?=([^']*)'/);
    if (!match) return [...issues, 'missing stale-doc lane in Fast-fail static gate'];
    const cmd = match[1];
    if (!cmd.includes('scripts/ops/stale-doc-check.js')) issues.push('stale-doc lane must run scripts/ops/stale-doc-check.js');
    if (/\|\|\s*true\b|;\s*true\b/.test(cmd)) issues.push('stale-doc lane contains fail-open bypass');
    return issues;
  }

  it('wires stale-doc-check.js into the merge-gate fast-fail static gate without fail-open bypasses (with controls)', () => {
    const raw = fs.readFileSync(CI_PATH, 'utf8');
    const wf = loadYaml(raw);
    assert.deepEqual(validateStaleDocLane(wf), []);
    // Negative controls: dropping the lane or adding || true must be caught.
    const dropped = loadYaml(raw.replace("--lane 'stale-doc=node scripts/ops/stale-doc-check.js'", "--lane 'other-doc=echo ok'"));
    assert.ok(validateStaleDocLane(dropped).some((m) => m.includes('missing stale-doc lane')));
    const softFailed = loadYaml(raw.replace("--lane 'stale-doc=node scripts/ops/stale-doc-check.js'", "--lane 'stale-doc=node scripts/ops/stale-doc-check.js || true'"));
    assert.ok(validateStaleDocLane(softFailed).some((m) => m.includes('fail-open bypass')));
  });
});

describe('GT-F.150 stale-doc checker — Control 5: hostile filesystem & manifest edge cases', () => {
  it('returns not_checked without crashing on directory at doc path, unreadable doc, non-dir systemd, and broken deploy files', (t) => {
    const dir = makeTempDir(t, 'gt-f150-fsedge-');
    writeRel(dir, 'src/app.js', 'module.exports = {};\n');
    writeRel(dir, 'docs/GOOD.md', '# Good\nLast updated: 2026-12-04\nCovers `src/app.js`.\n');
    fs.mkdirSync(path.join(dir, 'docs/DIR_DOC.md'), { recursive: true });
    writeRel(dir, 'infra/systemd', 'not-a-directory\n');
    const manifest = { docs: [{ path: 'docs/GOOD.md', covers: ['src/app.js'] }, { path: 'docs/DIR_DOC.md', covers: ['src/app.js'] }] };
    const lag = checkLivingDocLag({ root: dir, manifest, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(lag.status, 'not_checked'); assert.equal(lag.notChecked.filter((n) => n.doc === 'docs/DIR_DOC.md').length, 1);
    const full = checkStaleDocs({ root: dir, manifest, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(full.status, 'not_checked'); assert.equal(full.notChecked.filter((n) => n.doc === 'docs/DIR_DOC.md').length, 1);
    assert.ok(full.notChecked.some((n) => n.doc === 'infra/systemd')); assert.equal(discoverSystemdUnits(dir).size, 0);
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const secretPath = path.join(dir, 'docs/SECRET.md');
      writeRel(dir, 'docs/SECRET.md', '# Secret\nLast updated: 2026-12-04\n');
      fs.chmodSync(secretPath, 0o000);
      t.after(() => { try { fs.chmodSync(secretPath, 0o600); } catch (err) { if (err) return; } });
      const unreadable = checkStaleDocs({ root: dir, manifest: { docs: [{ path: 'docs/GOOD.md', covers: ['src/app.js'] }, { path: 'docs/SECRET.md', covers: ['src/app.js'] }] }, getNewestCommitDate: () => '2026-12-01', knownSystemdUnits: [] });
      assert.equal(unreadable.status, 'not_checked'); assert.equal(unreadable.notChecked.filter((n) => n.doc === 'docs/SECRET.md').length, 1);
    }
    fs.mkdirSync(path.join(dir, '.env.example'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'scripts/deploy/dir.sh'), { recursive: true });
    fs.symlinkSync(path.join(dir, 'scripts/deploy/nonexistent.sh'), path.join(dir, 'scripts/deploy/broken.js'));
    writeRel(dir, 'scripts/deploy/ok.sh', 'echo "${DEPLOY_REAL_VAR:-1}"\n');
    writeRel(dir, 'website/app/lib/env-catalogue.js', 'module.exports = { ALIASES: { CANONICAL_ALIAS_KEY: ["LEGACY_ALIAS_VAL"] } };\n');
    const envVars = loadRepoEnvVars(dir);
    assert.ok(envVars instanceof Set && envVars.has('DEPLOY_REAL_VAR') && envVars.has('CANONICAL_ALIAS_KEY') && envVars.has('LEGACY_ALIAS_VAL'));
  });

  it('returns not_checked (never passed) for missing doc or broken symlink with empty covers alongside a passing doc', (t) => {
    const dir = makeTempDir(t, 'gt-f150-broken-');
    writeRel(dir, 'src/app.js', 'module.exports = {};\n');
    writeRel(dir, 'docs/GOOD.md', '# Good\nLast updated: 2026-12-04\nCovers `src/app.js`.\n');
    fs.symlinkSync(path.join(dir, 'docs/DOES_NOT_EXIST.md'), path.join(dir, 'docs/BROKEN_LINK.md'));
    const resBroken = checkStaleDocs({ root: dir, manifest: { docs: [{ path: 'docs/GOOD.md', covers: ['src/app.js'] }, { path: 'docs/BROKEN_LINK.md', covers: [] }] }, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(resBroken.status, 'not_checked'); assert.equal(resBroken.notChecked.filter((n) => n.doc === 'docs/BROKEN_LINK.md').length, 1);
    const resMissing = checkStaleDocs({ root: dir, manifest: { docs: [{ path: 'docs/GOOD.md', covers: ['src/app.js'] }, { path: 'docs/MISSING_PLAN.json', covers: [] }] }, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(resMissing.status, 'not_checked'); assert.equal(resMissing.notChecked.filter((n) => n.doc === 'docs/MISSING_PLAN.json').length, 1);
  });

  it('returns not_checked without throwing TypeError on malformed manifest entries with non-string path', (t) => {
    const dir = makeTempDir(t, 'gt-f150-malformed-');
    writeRel(dir, 'src/app.js', 'module.exports = {};\n');
    writeRel(dir, 'docs/GOOD.md', '# Good\nLast updated: 2026-12-04\nCovers `src/app.js`.\n');
    const manifest = { docs: [{ path: 'docs/GOOD.md', covers: ['src/app.js'] }, { path: 123, covers: ['src/app.js'] }, { path: '   ', covers: [] }, null] };
    const lag = checkLivingDocLag({ root: dir, manifest, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(lag.status, 'not_checked'); assert.equal(lag.notChecked.length, 3);
    const full = checkStaleDocs({ root: dir, manifest, getNewestCommitDate: () => '2026-12-01' });
    assert.equal(full.status, 'not_checked'); assert.equal(full.notChecked.length, 3);
  });
});
