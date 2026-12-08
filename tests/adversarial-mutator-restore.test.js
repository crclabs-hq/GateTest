'use strict';
/**
 * The mutator writes mutants IN PLACE in the checkout. A run that is ended
 * must leave the source as it found it.
 *
 * Review of PR 7018 (comment 6446884c) reproduced this with the real run(),
 * a temp repo, a 3 s fake gate and SIGTERM to the process group. Because the
 * gate ran under spawnSync, the SIGTERM handler could not run while a gate
 * was in flight. The cleanup then removed the handler, so the signal was
 * swallowed, the loop wrote the next mutant, and a later SIGKILL left the
 * file mutated.
 *
 * Covered here:
 *   1. SIGTERM mid-gate: the file is restored, no further mutant is
 *      written or scanned, the report says NOT CHECKED: terminated, exit 143.
 *   2. SIGKILL: the sidecar the run wrote before mutating is restored at the
 *      next start (and by --restore-only).
 */
const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const crypto = require('node:crypto');
const { makeTempDir } = require('./helpers/tmp-dir');

const AM = require('../website/app/lib/trainers/adversarial-mutator.js');

const MODULE = path.join(__dirname, '..', 'website', 'app', 'lib', 'trainers', 'adversarial-mutator.js');
const SOURCE = [
  "'use strict';",
  'function a(x) { return x === 1; }',
  'function b(x) { return x !== 2; }',
  'function c(x) { return x === 3; }',
  'module.exports = { a, b, c };',
  '',
].join('\n');

function repoWithLoggingGate(delayMs) {
  const repo = makeTempDir('gt-amr-repo-');
  fs.mkdirSync(path.join(repo, 'src'));
  fs.writeFileSync(path.join(repo, 'src', 'calc.js'), SOURCE);
  const log = path.join(repo, 'gate-calls.log');
  const gate = path.join(makeTempDir('gt-amr-gate-'), 'gate.js');
  // Records what the file held when it was scanned, then answers like the
  // gate (an empty issues list). The baseline scan (call #1) answers
  // immediately; mutant scans (call >= 2) hold open for delayMs so tests can
  // deliver SIGTERM/SIGKILL while the gate is in flight.
  fs.writeFileSync(gate, [
    "const fs = require('fs');",
    `const log = ${JSON.stringify(log)};`,
    `fs.appendFileSync(log, JSON.stringify(fs.readFileSync(${JSON.stringify(path.join(repo, 'src', 'calc.js'))}, 'utf8')) + '\\n');`,
    "const n = fs.readFileSync(log, 'utf8').trim().split('\\n').filter(Boolean).length;",
    'const reply = () => process.stdout.write(JSON.stringify({ issues: [] }));',
    `if (n === 1) reply(); else setTimeout(reply, ${delayMs});`,
  ].join('\n'));
  return { repo, log, gate };
}

function sha256(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A real run, SIGKILLed while the gate scans its first mutant. */
async function killedRun() {
  const { repo, log, gate } = repoWithLoggingGate(10_000);
  const driver = [
    `const AM = require(${JSON.stringify(MODULE)});`,
    `AM.run({ repoRoot: ${JSON.stringify(repo)}, gateBin: ${JSON.stringify(gate)}, maxFiles: 1, maxMutationsPerFile: 3 });`,
  ].join('\n');
  const child = spawn(process.execPath, ['-e', driver], { detached: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await waitFor(() => calls(log).length >= 2, 20_000);
  process.kill(-child.pid, 'SIGKILL');
  await exited;
  const file = path.join(repo, 'src', 'calc.js');
  const mutant = fs.readFileSync(file, 'utf8');
  assert.notStrictEqual(mutant, SOURCE, 'the kill left the file mutated');
  assert.ok(fs.existsSync(AM.sidecarPath(repo)));
  return { repo, file, mutant };
}

function calls(log) {
  try { return fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)); } catch { return []; }
}

function waitFor(cond, ms) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const tick = () => {
      if (cond()) return resolve();
      if (Date.now() - t0 > ms) return reject(new Error('timed out waiting'));
      setTimeout(tick, 50);
    };
    tick();
  });
}

test('SIGTERM while a gate is scanning a mutant: restored, no further mutant, NOT CHECKED: terminated', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, log, gate } = repoWithLoggingGate(3000);
  const out = path.join(repo, 'report.json');
  const driver = [
    `const AM = require(${JSON.stringify(MODULE)});`,
    `const o = { repoRoot: ${JSON.stringify(repo)}, gateBin: ${JSON.stringify(gate)}, maxFiles: 1, maxMutationsPerFile: 3, reportPath: ${JSON.stringify(out)} };`,
    // (main's module has no runCli: run() and write the report, so the case is red on behaviour)
    "if (AM.runCli) AM.runCli(o); else AM.run(o).then((r) => require('fs').writeFileSync(o.reportPath, JSON.stringify(r)));",
  ].join('\n');
  const child = spawn(process.execPath, ['-e', driver], { detached: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', (code, signal) => resolve({ code, signal })));

  // Baseline + the first mutant are in the gate: the file is mutated now.
  await waitFor(() => calls(log).length >= 2, 20_000);
  assert.notStrictEqual(calls(log)[1], SOURCE, 'the gate was scanning a mutant');
  process.kill(-child.pid, 'SIGTERM');
  const { code } = await exited;

  assert.strictEqual(fs.readFileSync(path.join(repo, 'src', 'calc.js'), 'utf8'), SOURCE, 'the source is restored');
  await new Promise((r) => setTimeout(r, 500));
  assert.strictEqual(calls(log).length, 2, 'no further mutant was written or scanned');
  assert.strictEqual(fs.readFileSync(path.join(repo, 'src', 'calc.js'), 'utf8'), SOURCE);
  assert.ok(!fs.existsSync(AM.sidecarPath(repo)), 'the sidecar is removed after the restore');
  assert.strictEqual(code, 143);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.ok(report.notChecked.some((n) => n.input === 'terminated'), JSON.stringify(report.notChecked));
  assert.match(AM.renderMarkdown(report), /NOT CHECKED/);
});

test('SIGKILL mid-gate leaves a sidecar; the next run restores the original first', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, log, gate } = repoWithLoggingGate(10_000);
  const driver = [
    `const AM = require(${JSON.stringify(MODULE)});`,
    `AM.run({ repoRoot: ${JSON.stringify(repo)}, gateBin: ${JSON.stringify(gate)}, maxFiles: 1, maxMutationsPerFile: 3 });`,
  ].join('\n');
  const child = spawn(process.execPath, ['-e', driver], { detached: true, stdio: 'ignore' });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  await waitFor(() => calls(log).length >= 2, 20_000);
  process.kill(-child.pid, 'SIGKILL');
  await exited;

  const file = path.join(repo, 'src', 'calc.js');
  assert.notStrictEqual(fs.readFileSync(file, 'utf8'), SOURCE, 'SIGKILL left the file mutated (nothing can run on SIGKILL)');
  assert.ok(fs.existsSync(AM.sidecarPath(repo)), 'but the original is in the sidecar');

  // --restore-only (the workflow's always-run step) puts it back.
  const r = spawnSync(process.execPath, [MODULE, '--restore-only', '--repo', repo], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), SOURCE);
  assert.ok(!fs.existsSync(AM.sidecarPath(repo)));
});

test('a run that starts with a sidecar from a killed run restores it before anything else', async () => {
  const repo = makeTempDir('gt-amr-side-');
  fs.mkdirSync(path.join(repo, 'src'));
  const file = path.join(repo, 'src', 'calc.js');
  const mutant = SOURCE.replace('x === 1', 'x !== 1');
  fs.writeFileSync(file, mutant);
  fs.mkdirSync(path.dirname(AM.sidecarPath(repo)), { recursive: true });
  fs.writeFileSync(AM.sidecarPath(repo), JSON.stringify({ file: 'src/calc.js', original: SOURCE, originalSha256: sha256(SOURCE), mutantSha256: sha256(mutant) }));
  const report = await AM.run({ repoRoot: repo, dryRun: true, maxFiles: 1 });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), SOURCE);
  assert.ok(!fs.existsSync(AM.sidecarPath(repo)));
  assert.deepStrictEqual(report.recoveredFromSidecar, ['src/calc.js']);
});

test('a sidecar that names a path outside the repo is refused, not written', async () => {
  const repo = makeTempDir('gt-amr-esc-');
  const outside = path.join(makeTempDir('gt-amr-out-'), 'victim.js');
  fs.writeFileSync(outside, 'keep');
  fs.mkdirSync(path.dirname(AM.sidecarPath(repo)), { recursive: true });
  fs.writeFileSync(AM.sidecarPath(repo), JSON.stringify({ file: path.relative(repo, outside), original: 'pwned' }));
  const r = AM.restoreFromSidecar(repo);
  assert.strictEqual(fs.readFileSync(outside, 'utf8'), 'keep');
  assert.strictEqual(r.restored.length, 0);
  assert.ok(r.errors.length > 0);
});

test('the nightly workflow restores tracked files after the trainers, always, from the sidecar first', () => {
  const yml = fs.readFileSync(path.join(__dirname, '..', '.gluecron', 'workflows', 'trainer-nightly.yml'), 'utf8');
  const at = yml.indexOf('name: Restore tracked files');
  assert.ok(at > 0, 'a restore step exists');
  assert.ok(at > yml.indexOf('name: Open / update trainer PR'), 'after the publish step copied the outputs');
  assert.ok(at < yml.indexOf('name: Verdict'), 'before the verdict');
  const step = yml.slice(at, yml.indexOf('name: Verdict'));
  assert.match(step, /if: always\(\)/);
  assert.match(step, /adversarial-mutator\.js --restore-only/);
  assert.match(step, /git checkout -- "\$f"/);
  assert.match(step, /rm -f \.gatetest\/adversarial-mutator-restore\.json/);
  assert.ok(step.indexOf('--restore-only') < step.indexOf('git checkout --'), 'sidecar first, then git');
});

// Review c3cecb67: the restore wrote the stored original over whatever the
// file held. These two overwrote a person's edit / newer content.

test('after a SIGKILL a person edits the file: --restore-only keeps the edit, keeps the sidecar, exits non-zero', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, file, mutant } = await killedRun();
  const edited = mutant + '// a human fix\n';
  fs.writeFileSync(file, edited);
  const r = spawnSync(process.execPath, [MODULE, '--restore-only', '--repo', repo], { encoding: 'utf8' });
  assert.notStrictEqual(r.status, 0, 'a skipped restore is not a clean exit');
  assert.match(r.stderr, /file changed since the mutator was killed — restore skipped/);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), edited, 'the edit is not wiped');
  assert.ok(fs.existsSync(AM.sidecarPath(repo)), 'the sidecar is kept for a human');
});

test('after a SIGKILL the file is replaced with newer content: the next run leaves it, NOT CHECKED, mutates nothing', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, file } = await killedRun();
  const newer = "'use strict';\nmodule.exports = { newer: true };\n";
  fs.writeFileSync(file, newer);
  const report = await AM.run({ repoRoot: repo, dryRun: true, maxFiles: 1 });
  assert.strictEqual(fs.readFileSync(file, 'utf8'), newer, 'the newer content is not replaced by the stale original');
  assert.deepStrictEqual(report.recoveredFromSidecar, []);
  assert.ok(report.notChecked.some((n) => n.input === 'sidecar' && /file changed since the mutator was killed — restore skipped/.test(n.reason)), JSON.stringify(report.notChecked));
  assert.strictEqual(report.mutationsTried, 0, 'nothing is mutated while a sidecar is unresolved');
  assert.ok(fs.existsSync(AM.sidecarPath(repo)));
});

test('after a SIGKILL the file already holds the original again: the sidecar is just removed', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, file } = await killedRun();
  fs.writeFileSync(file, SOURCE); // e.g. git checkout ran first
  const r = spawnSync(process.execPath, [MODULE, '--restore-only', '--repo', repo], { encoding: 'utf8' });
  assert.strictEqual(r.status, 0, r.stderr);
  assert.strictEqual(fs.readFileSync(file, 'utf8'), SOURCE);
  assert.ok(!fs.existsSync(AM.sidecarPath(repo)));
});

test('the sidecar records sha256 of the original and of the mutant', { skip: process.platform === 'win32' && 'POSIX signals' }, async () => {
  const { repo, mutant } = await killedRun();
  const side = JSON.parse(fs.readFileSync(AM.sidecarPath(repo), 'utf8'));
  assert.strictEqual(side.originalSha256, sha256(SOURCE));
  assert.strictEqual(side.mutantSha256, sha256(mutant));
});
