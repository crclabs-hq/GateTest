'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const { cleanFixAttemptsStore, classifyFixAttemptRecord } = require('../src/core/fix-attempts-cleanup');
const PM = require('../website/app/lib/trainers/pattern-miner');

const ROOT = path.resolve(__dirname, '..');
const CLEAN_CLI = path.join(ROOT, 'scripts', 'ops', 'clean-fix-attempts.js');
const NOT_CHECKED_CLI = path.join(ROOT, 'scripts', 'ops', 'trainer-not-checked.js');
const FLYWHEEL_WF = path.join(ROOT, '.gluecron', 'workflows', 'flywheel-train.yml'); // retired-ok: literal workflow directory path
const TRAINER_WF = path.join(ROOT, '.gluecron', 'workflows', 'trainer-nightly.yml'); // retired-ok: literal workflow directory path

function writeJsonl(filePath, lines) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, lines.map((l) => (typeof l === 'string' ? l : JSON.stringify(l))).join('\n') + (lines.length ? '\n' : ''), 'utf8');
  return filePath;
}

function stepScript(ymlText, stepName) {
  const lines = ymlText.split('\n');
  const start = lines.findIndex((l) => l.includes(`- name: ${stepName}`));
  assert.ok(start >= 0, `missing workflow step: ${stepName}`);
  const runIdx = lines.findIndex((l, i) => i > start && /^\s+run: \|\s*$/.test(l));
  const indent = lines[runIdx + 1].match(/^\s*/)[0].length;
  const out = [];
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    if (lines[i].trim() !== '' && lines[i].match(/^\s*/)[0].length < indent) break;
    out.push(lines[i].slice(indent));
  }
  return out.join('\n');
}

describe('GT-F.9 fix-attempts store cleanup — positive controls', () => {
  it('dry-run inspects without mutating disk, --apply purges fixtures while keeping production rows byte-for-byte, and re-run is idempotent', async () => {
    const dir = makeTempDir('gt-f9-clean-pos-');
    const storePath = path.join(dir, 'fix-attempts.jsonl');
    const realRows = [
      { ts: '2026-12-01T10:00:00Z', layer: 'ast', success: true, issueRuleKey: 'security:sql-injection', module: 'security', repo: 'ccantynz/gatetest', id: 'run-prod-101' },
      { ts: '2026-12-02T11:00:00Z', layer: 'rule', success: true, issueRuleKey: 'secrets:aws-key', module: 'secrets', url: 'https://merjax.com/ccantynz/gatetest' },
      { ts: '2026-12-03T12:00:00Z', layer: 'recipe', success: true, issueRuleKey: 'perf:event-cleanup', module: 'test-utils', repo: 'acme/my-test-repo-helper' },
    ];
    const fixtureRows = [
      { ts: '2026-10-24T00:00:00Z', layer: 'claude', success: true, issueRuleKey: 'totally-novel-rule', module: 'security' },
      { ts: '2026-10-24T00:01:00Z', layer: 'ast', success: true, issueRuleKey: 'rule-A', module: 'security' },
      { ts: '2026-10-24T00:02:00Z', layer: 'rule', success: true, issueRuleKey: 'js-eval', repo: 'org/test-repo' },
      { ts: '2026-10-24T00:03:00Z', layer: 'rule', success: true, issueRuleKey: 'js-eval', url: 'https://api.example.com/repo' },
      { ts: '2026-10-24T00:04:00Z', layer: 'ast', success: true, issueRuleKey: 'js-eval', id: 'fixture-run-001' },
      { ts: '2026-10-24T00:05:00Z', layer: 'ast', success: true, issueRuleKey: 'js-eval', runId: 'sentinel:99' },
      { ts: '2026-10-24T00:06:00Z', layer: 'ast', success: true, issueRuleKey: 'js-eval', fixture: true },
    ];
    writeJsonl(storePath, [realRows[0], fixtureRows[0], fixtureRows[1], realRows[1], ...fixtureRows.slice(2), realRows[2]]);
    const beforeRaw = fs.readFileSync(storePath, 'utf8');

    const dryCli = spawnSync(process.execPath, [CLEAN_CLI, '--path', storePath, '--json'], { encoding: 'utf8' });
    assert.equal(dryCli.status, 0, dryCli.stderr);
    const dryReport = JSON.parse(dryCli.stdout);
    assert.deepEqual([dryReport.status, dryReport.applied, dryReport.dryRun, dryReport.wouldPurgeCount, dryReport.keptCount], ['POLLUTED', false, true, fixtureRows.length, realRows.length]);
    assert.equal(fs.readFileSync(storePath, 'utf8'), beforeRaw, 'dry-run must not modify file');

    const sessionPath = writeJsonl(path.join(dir, 'session-fixes.jsonl'), [{ commitSha: 'a'.repeat(40), subject: 'fix(security): harden sql check', module: 'security', testsAdded: 1 }]);
    const mcpPath = writeJsonl(path.join(dir, 'mcp.jsonl'), [{ tool: 'scan_local', success: true }]);
    const beforeMine = await PM.mine({ sessionFixPath: sessionPath, fixAttemptPath: storePath, mcpTelemetryPath: mcpPath });
    assert.ok(beforeMine.notChecked.some((n) => n.input === 'fix-attempts'));

    const applyCli = spawnSync(process.execPath, [CLEAN_CLI, '--path', storePath, '--apply', '--json'], { encoding: 'utf8' });
    assert.equal(applyCli.status, 0, applyCli.stderr);
    const applyReport = JSON.parse(applyCli.stdout);
    assert.deepEqual([applyReport.status, applyReport.applied, applyReport.purgedCount, applyReport.keptCount], ['CLEANED', true, fixtureRows.length, realRows.length]);
    assert.deepEqual(fs.readFileSync(storePath, 'utf8').trim().split('\n'), realRows.map((r) => JSON.stringify(r)));

    const second = cleanFixAttemptsStore(storePath, { apply: true });
    assert.deepEqual([second.status, second.applied, second.purgedCount, second.keptCount], ['CLEAN', false, 0, realRows.length]);

    const afterMine = await PM.mine({ sessionFixPath: sessionPath, fixAttemptPath: storePath, mcpTelemetryPath: mcpPath });
    assert.deepEqual(afterMine.notChecked, []);
    assert.equal(afterMine.fixtureRecordsExcluded.count, 0);
    for (const row of realRows) assert.equal(classifyFixAttemptRecord(row).polluted, false);
  });
});

describe('GT-F.9 fix-attempts store cleanup — negative & fail-closed controls', () => {
  it('returns honest NOT CHECKED (CLI exit 2) on missing, directory, symlink, empty, or corrupt stores without mutating disk', () => {
    const dir = makeTempDir('gt-f9-clean-neg-');
    const missing = spawnSync(process.execPath, [CLEAN_CLI, '--path', path.join(dir, 'absent.jsonl'), '--apply', '--json'], { encoding: 'utf8' });
    assert.equal(missing.status, 2);
    assert.equal(JSON.parse(missing.stdout).status, 'NOT CHECKED');
    assert.match(JSON.parse(missing.stdout).reason, /not found/);

    assert.equal(cleanFixAttemptsStore(dir, { apply: true }).status, 'NOT CHECKED');
    const realTarget = writeJsonl(path.join(dir, 'real.jsonl'), [{ issueRuleKey: 'totally-novel-rule', layer: 'ast', success: true }]);
    const linkPath = path.join(dir, 'link.jsonl');
    fs.symlinkSync(realTarget, linkPath);
    assert.equal(cleanFixAttemptsStore(linkPath, { apply: true }).status, 'NOT CHECKED');

    const emptyPath = writeJsonl(path.join(dir, 'empty.jsonl'), []);
    assert.equal(cleanFixAttemptsStore(emptyPath, { apply: true }).status, 'NOT CHECKED');

    const corruptPath = writeJsonl(path.join(dir, 'corrupt.jsonl'), [JSON.stringify({ issueRuleKey: 'security:sql-injection', layer: 'ast', success: true }), '{not-valid-json']);
    const corruptBefore = fs.readFileSync(corruptPath, 'utf8');
    const corruptCli = spawnSync(process.execPath, [CLEAN_CLI, '--path', corruptPath, '--apply', '--json'], { encoding: 'utf8' });
    assert.equal(corruptCli.status, 2);
    assert.equal(JSON.parse(corruptCli.stdout).status, 'NOT CHECKED');
    assert.match(JSON.parse(corruptCli.stdout).reason, /1 malformed JSONL line/);
    assert.equal(fs.readFileSync(corruptPath, 'utf8'), corruptBefore, 'corrupt store must never be rewritten');

    for (const bad of [['--path', '--apply'], ['--path', ''], ['--path=']]) {
      assert.equal(spawnSync(process.execPath, [CLEAN_CLI, ...bad], { encoding: 'utf8' }).status, 64, `expected EX_USAGE 64 for ${bad.join(' ')}`);
    }
    for (const bad of [['--existing='], ['--existing'], ['--existing', '--foo']]) {
      const r = spawnSync(process.execPath, [NOT_CHECKED_CLI, ...bad], { encoding: 'utf8' });
      assert.notEqual(r.status, 0, `expected non-zero exit for ${bad.join(' ')}`);
    }
  });
});

describe('GT-F.9 nightly workflow contract — honest single-NOT-CHECKED verdict & zero error-swallow hacks', () => {
  const flywheelYml = fs.readFileSync(FLYWHEEL_WF, 'utf8');
  const trainerYml = fs.readFileSync(TRAINER_WF, 'utf8');
  const execLines = (text) => text.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');

  it('flywheel-train.yml has zero silent || true / continue-on-error / || echo "{}" hacks and invokes clean-fix-attempts.js --apply', () => {
    const code = execLines(flywheelYml);
    assert.doesNotMatch(code, /\|\|\s*true\b|;\s*true\b|\bset\s+\+e\b/);
    assert.doesNotMatch(code, /continue-on-error\s*:\s*true/i);
    assert.doesNotMatch(code, /\|\|\s*echo\s+["']\{\}["']/);
    assert.match(code, /scripts\/ops\/clean-fix-attempts\.js\s+--path\s+"\$STORE"\s+--apply\s+--json/);
    assert.match(code, /DATABASE_URL:\s*\$\{\{\s*secrets\.DATABASE_URL\s*\}\}/);
    const calibStep = stepScript(flywheelYml, 'Run confidence-calibrator check');
    const rmIdx = calibStep.indexOf('rm -f .flywheel/confidence-calibrator.json');
    assert.ok(rmIdx >= 0 && rmIdx < calibStep.indexOf('confidence-calibrator.js'), 'must remove stale .flywheel/confidence-calibrator.json before running calibrator');
  });

  it('flywheel-train.yml reports exactly ONE honest NOT CHECKED reason when DATABASE_URL is unset or placeholder, and PASSED only when clean', () => {
    const calibScript = stepScript(flywheelYml, 'Run confidence-calibrator check');
    const verdictScript = stepScript(flywheelYml, 'Verdict — what was NOT checked');

    for (const dbVal of ['', '${{ secrets.DATABASE_URL }}']) {
      const runDir = makeTempDir('gt-f9-wf-run-');
      for (const rel of ['scripts', 'website', 'src']) fs.symlinkSync(path.join(ROOT, rel), path.join(runDir, rel));
      fs.mkdirSync(path.join(runDir, '.flywheel'), { recursive: true });
      fs.writeFileSync(path.join(runDir, '.flywheel', 'not-checked.txt'), '', 'utf8');
      fs.writeFileSync(path.join(runDir, '.flywheel', 'confidence-calibrator.json'), '{"notChecked":[]}', 'utf8');

      const cal = spawnSync('bash', ['-e', '-c', calibScript], { cwd: runDir, encoding: 'utf8', env: { ...process.env, DATABASE_URL: dbVal } });
      assert.equal(cal.status, 0, cal.stderr);
      const ncLines = fs.readFileSync(path.join(runDir, '.flywheel', 'not-checked.txt'), 'utf8').trim().split('\n').filter(Boolean);
      assert.equal(ncLines.length, 1, `expected exactly 1 NOT CHECKED reason, got: ${JSON.stringify(ncLines)}`);
      assert.match(ncLines[0], /DATABASE_URL is not set/);

      const verdict = spawnSync('bash', ['-e', '-c', verdictScript], { cwd: runDir, encoding: 'utf8' });
      assert.equal(verdict.status, 1, 'verdict must not fake exit 0 when NOT CHECKED');
      assert.match(verdict.stdout, /NOT CHECKED tonight \(1 reason\(s\)\)/);
      assert.match(verdict.stdout, /DATABASE_URL is not set/);
      assert.doesNotMatch(verdict.stdout, /\bPASSED\b/);
    }

    const cleanDir = makeTempDir('gt-f9-wf-clean-');
    fs.mkdirSync(path.join(cleanDir, '.flywheel'), { recursive: true });
    fs.writeFileSync(path.join(cleanDir, '.flywheel', 'not-checked.txt'), '', 'utf8');
    const ok = spawnSync('bash', ['-e', '-c', verdictScript], { cwd: cleanDir, encoding: 'utf8' });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /PASSED:/);

    fs.rmSync(path.join(cleanDir, '.flywheel', 'not-checked.txt'));
    const missing = spawnSync('bash', ['-e', '-c', verdictScript], { cwd: cleanDir, encoding: 'utf8' });
    assert.equal(missing.status, 1);
    assert.match(missing.stdout, /NOT CHECKED: setup step never ran/);
  });

  it('trainer-nightly.yml cleans fixture-polluted fix-attempts before pattern-miner, guards empty stores, and surfaces real .reason on exit 2', () => {
    const cleanIdx = trainerYml.indexOf('name: Clean fixture-polluted fix-attempts store');
    const minerIdx = trainerYml.indexOf('name: Run pattern-miner trainer');
    assert.ok(cleanIdx > 0 && cleanIdx < minerIdx, 'cleanup step must run before pattern-miner');
    const cleanScript = stepScript(trainerYml, 'Clean fixture-polluted fix-attempts store');
    assert.match(cleanScript, /if \[ -L "\$STORE" \] \|\| \[ -s "\$STORE" \]; then/);
    assert.match(cleanScript, /scripts\/ops\/clean-fix-attempts\.js\s+--path\s+"\$STORE"\s+--apply/);

    const runStep = (setupStore) => {
      const dir = makeTempDir('gt-f9-tn-step-');
      for (const rel of ['scripts', 'src']) fs.symlinkSync(path.join(ROOT, rel), path.join(dir, rel));
      const home = path.join(dir, 'home');
      const store = path.join(home, '.gatetest', 'telemetry', 'fix-attempts.jsonl');
      setupStore(store);
      const r = spawnSync('bash', ['-e', '-c', cleanScript], { cwd: dir, encoding: 'utf8', env: { ...process.env, HOME: home } });
      assert.equal(r.status, 0, r.stderr);
      return fs.readFileSync(path.join(dir, '.gatetest-train', 'not-checked.txt'), 'utf8').trim();
    };
    assert.equal(runStep((s) => writeJsonl(s, [])), '', '0-byte store must not emit duplicate NOT CHECKED');
    assert.match(runStep((s) => writeJsonl(s, ['{bad-json'])), /1 malformed JSONL line/);
    assert.match(runStep((s) => {
      fs.mkdirSync(path.dirname(s), { recursive: true });
      fs.symlinkSync('/nonexistent/target.jsonl', s);
    }), /regular file/);
  });
});
