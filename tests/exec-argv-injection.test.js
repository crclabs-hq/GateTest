// A value that came from the scanned repository is never parsed as shell
// syntax. Each test plants a name that is a command substitution
// (`$(touch PWNED)`) in the one place the engine used to interpolate it into a
// shell string, then asserts BOTH halves of a control pair:
//   - the marker file PWNED was not created (the name stayed data), and
//   - the call still returned the right answer for that name (the argv form
//     did not just fail closed into "nothing found").
// Companion to tests/exec-argv-guard.test.js, which forbids the shape in
// src/ and bin/; this file proves the converted paths behave.
'use strict';

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

// Windows forbids `"` in file names, so the hostile names cannot exist there.
const SKIP = process.platform === 'win32' ? 'file names with a double quote cannot exist on Windows' : false;

const MARKER = 'PWNED';
const HOSTILE_REF = `main$(touch ${MARKER})`;
const hostileName = (ext) => `a"$(touch ${MARKER})"${ext}`;

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@t', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@t' };
function git(dir, ...args) {
  return execFileSync('git', args, { cwd: dir, encoding: 'utf8', env: GIT_ENV, stdio: ['pipe', 'pipe', 'pipe'] });
}

/** A repo on `main` with one commit, ready for a `feature` branch. */
function tmpRepo(branch = 'main') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-'));
  git(dir, 'init', '-q', '-b', branch);
  fs.writeFileSync(path.join(dir, 'README.md'), '# base\n');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'base');
  return dir;
}

function commitFile(dir, name, content, message) {
  fs.writeFileSync(path.join(dir, name), content);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message);
}

const planted = (dir) => fs.existsSync(path.join(dir, MARKER));
const cleanup = (dir) => fs.rmSync(dir, { recursive: true, force: true });

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); },
  };
}

describe('hostile file names reach git and node as data', { skip: SKIP }, () => {
  test('secrets: _isGitIgnored answers for a name holding $( ) and quotes', () => {
    const SecretsModule = require('../src/modules/secrets');
    const dir = tmpRepo();
    try {
      fs.writeFileSync(path.join(dir, '.gitignore'), '*.pem\n');
      const bad = hostileName('.pem');
      const mod = new SecretsModule();
      assert.strictEqual(mod._isGitIgnored(dir, bad), true, 'the ignored hostile name is reported ignored (control)');
      assert.strictEqual(mod._isGitIgnored(dir, hostileName('.key')), false, 'a hostile name no rule ignores is not ignored (control)');
      assert.strictEqual(mod._isGitIgnored(dir, 'plain.txt'), false);
      assert.strictEqual(planted(dir), false, 'the command substitution must not run');
    } finally { cleanup(dir); }
  });

  test('syntax: node --check on an ESM file with a hostile name — passes, and a broken ESM file still fails', async () => {
    const SyntaxModule = require('../src/modules/syntax');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-syn-'));
    try {
      const bad = hostileName('.mjs');
      fs.writeFileSync(path.join(dir, bad), 'export const ok = 1;\n');
      fs.writeFileSync(path.join(dir, 'broken.mjs'), 'export const = ;\n');
      const result = makeResult();
      await new SyntaxModule().run(result, { projectRoot: dir });
      assert.strictEqual(planted(dir), false, 'the command substitution must not run');
      const good = result.checks.find((c) => c.name === `syntax:${bad}`);
      assert.ok(good && good.passed === true, 'the valid hostile-named ESM file is checked and passes (control)');
      const broken = result.checks.find((c) => c.name === 'syntax:broken.mjs');
      assert.ok(broken && broken.passed === false, 'a real ESM syntax error is still reported (control)');
    } finally { cleanup(dir); }
  });

  test('fake-fix-detector: the fix-commit lookup for a hostile file name runs git, not a shell', () => {
    const FakeFixDetector = require('../src/modules/fake-fix-detector');
    const dir = tmpRepo();
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      const bad = hostileName('.js');
      commitFile(dir, bad, 'x\n', 'fix: make it pass');
      const mod = new FakeFixDetector();
      assert.strictEqual(mod._fixCommitTouching(dir, 'main..HEAD', bad), 'fix: make it pass', 'git finds the commit for the hostile name (control)');
      assert.strictEqual(mod._fixCommitTouching(dir, 'main..HEAD', 'README.md'), null, 'a file no fix commit touched has none (control)');
      assert.strictEqual(planted(dir), false);
    } finally { cleanup(dir); }
  });

  test('fake-fix-detector: a hostile --against ref is not run, and the diff still comes from the fallbacks (defence in depth: the base is a resolved sha)', () => {
    const FakeFixDetector = require('../src/modules/fake-fix-detector');
    const dir = tmpRepo();
    try {
      fs.writeFileSync(path.join(dir, 'README.md'), '# changed\n');
      const mod = new FakeFixDetector();
      const diff = mod._getDiff(dir, {}, { against: HOSTILE_REF });
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      assert.match(diff, /\+# changed/, 'the working-tree diff is still returned (control)');
    } finally { cleanup(dir); }
  });

  test('pr-size: a hostile --against ref is not run; a real ref sizes the branch', () => {
    const PrSizeModule = require('../src/modules/pr-size');
    // Trunk is not `main`/`master`, so diff-base resolves nothing and the
    // legacy `against` path — the one that interpolated the ref — is the one that runs.
    const dir = tmpRepo('trunk');
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      commitFile(dir, 'added.js', 'a\nb\nc\n', 'add');
      const mod = new PrSizeModule();
      const hostile = mod._getDiff(dir, {}, { against: `trunk$(touch ${MARKER})` });
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      assert.match(hostile, /added\.js/, 'the last-commit fallback still answers (control)');
      const real = mod._getDiff(dir, {}, { against: 'trunk' });
      assert.match(real, /3\s+0\s+added\.js/, 'a real ref sizes the branch (control)');
    } finally { cleanup(dir); }
  });

  test('pr-quality: a hostile merge base is not run; a real one lists the commits and files', () => {
    const PrQualityModule = require('../src/modules/pr-quality');
    const dir = tmpRepo();
    try {
      const base = git(dir, 'rev-parse', 'HEAD').trim();
      commitFile(dir, 'feature.js', 'x\n', 'add feature');
      const mod = new PrQualityModule();
      assert.deepStrictEqual(mod._listCommits(dir, HOSTILE_REF), []);
      assert.strictEqual(mod._listChangedFiles(dir, HOSTILE_REF), null, 'an unusable base is not-checked, never a clean PR');
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      assert.strictEqual(mod._listCommits(dir, base).length, 1, 'a real base lists the commit (control)');
      assert.deepStrictEqual(mod._listChangedFiles(dir, base), ['feature.js'], 'a real base lists the file (control)');
    } finally { cleanup(dir); }
  });

  test('runner: --since with a hostile ref is an error, not a command; a real ref lists the files', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const dir = tmpRepo();
    try {
      commitFile(dir, 'changed.js', 'x\n', 'change');
      const runner = new GateTestRunner({ projectRoot: dir, config: {} });
      const hostile = runner._resolveIncrementalFiles(HOSTILE_REF);
      assert.ok(hostile.error, 'an unknown ref is reported as an error');
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      const real = runner._resolveIncrementalFiles('HEAD~1');
      assert.deepStrictEqual(real.files.map((f) => path.basename(f)), ['changed.js'], 'a real ref resolves (control)');
    } finally { cleanup(dir); }
  });

  test('runner: --diff against a hostile incrementalSince ref is not run (defence in depth: the base is a resolved sha)', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const dir = tmpRepo();
    try {
      commitFile(dir, 'changed.js', 'x\n', 'change');
      fs.writeFileSync(path.join(dir, 'README.md'), '# edited\n');
      const runner = new GateTestRunner({ projectRoot: dir, config: {} }, { incrementalSince: HOSTILE_REF });
      const files = runner._getChangedFiles();
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      assert.ok(Array.isArray(files) && files.includes('README.md'), 'the unstaged change is still listed (control)');
    } finally { cleanup(dir); }
  });

  test('smart-suite-selector: a hostile base ref is not run; a real base lists the files', () => {
    const { getChangedFiles } = require('../src/core/smart-suite-selector');
    const dir = tmpRepo();
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      commitFile(dir, 'feature.js', 'x\n', 'add');
      assert.deepStrictEqual(getChangedFiles(dir, HOSTILE_REF), []);
      assert.strictEqual(planted(dir), false, 'the ref must not execute');
      assert.deepStrictEqual(getChangedFiles(dir, 'main'), ['feature.js'], 'a real base lists the file (control)');
    } finally { cleanup(dir); }
  });

  test('regression-predictor: co-change history for a hostile file name runs git, not a shell', () => {
    const { getCoChangedFiles } = require('../src/modules/regression-predictor');
    const dir = tmpRepo();
    try {
      const bad = hostileName('.js');
      fs.writeFileSync(path.join(dir, bad), 'x\n');
      fs.writeFileSync(path.join(dir, 'partner.js'), 'y\n');
      git(dir, 'add', '-A');
      git(dir, 'commit', '-q', '-m', 'together');
      const coupled = getCoChangedFiles([bad], dir);
      assert.strictEqual(planted(dir), false, 'the command substitution must not run');
      assert.ok(coupled.some((c) => c.file === 'partner.js' && c.count === 1), 'git answers for the hostile name: the file it changed with is found (control)');
    } finally { cleanup(dir); }
  });

  test('bidirectional-test-gate: a generated test with a hostile path is run by node, not a shell', async () => {
    const { verifyGeneratedTest } = require('../src/core/bidirectional-test-gate');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-bidi-'));
    try {
      const sourceFilePath = path.join(dir, 'src.js');
      fs.writeFileSync(sourceFilePath, 'module.exports = () => 0;\n');
      const testPath = path.join(dir, hostileName('.test.js'));
      const testContent = "const assert = require('node:assert');\nconst test = require('node:test');\ntest('f', () => assert.strictEqual(require('./src.js')(), 1));\n";
      const out = await verifyGeneratedTest({
        testPath, testContent, sourceFilePath,
        originalContent: 'module.exports = () => 0;\n',
        fixedContent: 'module.exports = () => 1;\n',
        projectRoot: dir,
      });
      assert.strictEqual(planted(dir), false, 'the command substitution must not run');
      assert.strictEqual(out.certified, true, 'the test fails on the buggy code and passes on the fix (control)');
    } finally { cleanup(dir); }
  });

  test('test-impact: a --diff-selected test file named $( ) is selected and run, never executed', () => {
    const { planTestRun } = require('../src/core/test-impact');
    const BaseModule = require('../src/modules/base-module');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-impact-'));
    try {
      fs.mkdirSync(path.join(dir, 'src'));
      fs.mkdirSync(path.join(dir, 'tests'));
      fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"p"}\n');
      fs.writeFileSync(path.join(dir, 'src', 'a.js'), 'module.exports = 1;\n');
      const bad = `a$(touch ${MARKER}).test.js`;
      fs.writeFileSync(path.join(dir, 'tests', bad),
        "const test = require('node:test');\nconst assert = require('node:assert');\ntest('selected-and-ran', () => assert.strictEqual(require('../src/a.js'), 1));\n");
      const plan = planTestRun({
        projectRoot: dir,
        runnerOptions: { diffOnly: true, changedFiles: ['src/a.js'] },
        testCommand: { name: 'Node.js test runner', command: 'node --test 2>&1' },
      });
      assert.ok(plan && plan.command, 'the hostile-named test is selected for the diff (control)');
      assert.deepStrictEqual(plan.impact.selected, [`tests/${bad}`]);
      const env = { ...process.env };
      delete env.NODE_TEST_CONTEXT;
      const r = new BaseModule('probe', 'probe')._exec(plan.command, { cwd: dir, env });
      assert.strictEqual(planted(dir), false, 'the file name must not execute');
      assert.strictEqual(r.exitCode, 0, `the selected test runs and passes (control): ${r.stdout}${r.stderr}`);
      assert.match(r.stdout, /selected-and-ran/);
    } finally { cleanup(dir); }
  });

  test('lint: ESLint is spawned with an argv — a gitignored directory with a hostile name stays one argument', {
    skip: SKIP || (process.platform === 'win32'),
  }, () => {
    const LintModule = require('../src/modules/lint');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-lint-'));
    try {
      const bin = path.join(dir, 'node_modules', '.bin');
      fs.mkdirSync(bin, { recursive: true });
      const argsFile = path.join(dir, 'eslint-args.json');
      // A stand-in eslint: records its argv, prints an empty report.
      fs.writeFileSync(path.join(bin, 'eslint'),
        `#!/usr/bin/env node\nrequire('fs').writeFileSync(${JSON.stringify(argsFile)}, JSON.stringify(process.argv.slice(2)));\nconsole.log('[]');\n`,
        { mode: 0o755 });
      const bad = `out$(touch ${MARKER})`;
      fs.mkdirSync(path.join(dir, bad));
      fs.writeFileSync(path.join(dir, '.gitignore'), `${bad}/\n`);
      fs.writeFileSync(path.join(dir, 'index.js'), 'module.exports = 1;\n');
      const result = makeResult();
      new LintModule()._runEslint(dir, result);
      assert.strictEqual(planted(dir), false, 'the directory name must not execute');
      const argv = JSON.parse(fs.readFileSync(argsFile, 'utf8'));
      const at = argv.indexOf('--ignore-pattern');
      assert.ok(at !== -1 && argv.includes(`${bad}/**`), `the hostile directory arrives as one intact argument (got ${JSON.stringify(argv)})`);
      assert.ok(argv.includes('--format') && argv.includes('json'), 'the fixed flags are intact (control)');
      assert.ok(result.checks.some((c) => c.name === 'lint:eslint' && c.passed), 'an empty report is a pass (control)');
    } finally { cleanup(dir); }
  });
});

describe('test-impact quoting', () => {
  const { quoteOne } = require('../src/core/test-impact');

  test('POSIX: $( ), ${ }, backticks, quotes and backslashes are escaped; a plain name is unchanged', () => {
    assert.strictEqual(quoteOne('tests/a.test.js', false), '"tests/a.test.js"');
    assert.strictEqual(quoteOne('a$(x)`y`"z"\\w.js', false), '"a\\$(x)\\`y\\`\\"z\\"\\\\w.js"');
  });

  test('win32: cmd.exe has no substitution; only the double quote is removed, as before', () => {
    assert.strictEqual(quoteOne('a"b$(x).js', true), '"ab$(x).js"');
  });
});

describe('BaseModule._execFile', () => {
  const BaseModule = require('../src/modules/base-module');
  const mod = new BaseModule('probe', 'probe');

  test('returns the same shape as _exec on success and on a failing exit', () => {
    const ok = mod._execFile('node', ['-e', 'process.stdout.write("hi")']);
    const okShell = mod._exec('node -e "process.stdout.write(\'hi\')"');
    assert.deepStrictEqual(Object.keys(ok).sort(), Object.keys(okShell).sort());
    assert.strictEqual(ok.stdout, 'hi');
    assert.strictEqual(ok.exitCode, 0);

    const bad = mod._execFile('node', ['-e', 'process.stderr.write("boom"); process.exit(3)']);
    assert.strictEqual(bad.exitCode, 3);
    assert.strictEqual(bad.stderr, 'boom');
    assert.strictEqual(bad.timedOut, false);
    assert.strictEqual(bad.spawnError, null);
  });

  test('a program that is not installed is spawnError, not a verdict', () => {
    const r = mod._execFile('gatetest-no-such-binary', []);
    assert.strictEqual(r.spawnError, 'ENOENT');
    assert.notStrictEqual(r.exitCode, 0);
  });

  test('a timeout is reported as timedOut', () => {
    const r = mod._execFile('node', ['-e', 'setTimeout(() => {}, 5000)'], { timeout: 200 });
    assert.strictEqual(r.timedOut, true);
  });

  test('arguments are never parsed by a shell', { skip: SKIP }, () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-ef-'));
    try {
      const r = mod._execFile('node', ['-e', 'process.stdout.write(process.argv[1])', `x$(touch ${MARKER})"; touch ${MARKER}; "`], { cwd: dir });
      assert.strictEqual(r.stdout, `x$(touch ${MARKER})"; touch ${MARKER}; "`);
      assert.strictEqual(planted(dir), false);
    } finally { cleanup(dir); }
  });
});

// ── option injection: a ref that git would read as a flag ─────────────────────
// An argv stops a shell parsing a value; it does not stop git reading
// `--output=/path/PWN` as an option and writing that file. Every ref that comes
// from data (a repo's .gatetest.json, --since, a live site's platform-status)
// passes isSafeRevision (src/core/diff-base.js) before it reaches git.

describe('isSafeRevision', () => {
  const { isSafeRevision, unsafeRevisions } = require('../src/core/diff-base');

  test('accepts the revisions the engine really passes to git', () => {
    for (const ok of ['main', 'origin/main', 'refs/heads/x', 'a'.repeat(40), 'abc1234', 'HEAD~1', 'HEAD^', 'v1.2.3', 'release/2026.10', '@{u}', 'v1^{commit}']) {
      assert.strictEqual(isSafeRevision(ok), true, ok);
    }
  });

  test('rejects an option, an empty value, control characters, a range and shell syntax', () => {
    for (const bad of ['-x', '--output=y', '--output=/tmp/PWN', '', 'a\nb', 'a\rb', 'a\0b', 'a b', 'a..b', 'main$(touch x)', 'a;b', '`id`', 'a"b', null, undefined, 5, {}]) {
      assert.strictEqual(isSafeRevision(bad), false, JSON.stringify(bad));
    }
  });

  test('unsafeRevisions lists only the set-but-unsafe refs', () => {
    assert.deepStrictEqual(unsafeRevisions(undefined, '', 'main', '--output=x', null), ['--output=x']);
  });
});

describe('a ref git would read as an option is ignored, never run', () => {
  const outDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gt-argv-out-'));
  const wrote = (out) => fs.readdirSync(out).filter((n) => n.startsWith('PWN'));

  test('pr-size: .gatetest.json `against` of --output=… writes nothing; the size is still computed (control)', async () => {
    const PrSizeModule = require('../src/modules/pr-size');
    const dir = tmpRepo('trunk');
    const out = outDir();
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      commitFile(dir, 'added.js', 'a\nb\nc\n', 'add');
      const against = `--output=${path.join(out, 'PWN')}`;
      const mod = new PrSizeModule();
      const diff = mod._getDiff(dir, {}, { against });
      assert.deepStrictEqual(wrote(out), [], 'git must not be given the option');
      assert.match(diff, /added\.js/, 'the last-commit fallback still sizes the change (control)');

      const result = makeResult();
      await mod.run(result, { projectRoot: dir, prSize: { against } });
      assert.deepStrictEqual(wrote(out), []);
      const note = result.checks.find((c) => c.name === 'pr-size:unsafe-ref');
      assert.ok(note && /unsafe ref ignored/.test(note.message), 'the ignored ref is said out loud');
      assert.ok(result.checks.some((c) => /^pr-size:/.test(c.name) && c.name !== 'pr-size:unsafe-ref' && c.name !== 'pr-size:no-diff'), 'a size verdict was still produced');
    } finally { cleanup(dir); cleanup(out); }
  });

  test('pr-size: the [pr-size-ok] bypass with an option-shaped base writes nothing; a real base still finds the trailer (control)', () => {
    const PrSizeModule = require('../src/modules/pr-size');
    const dir = tmpRepo('trunk');
    const out = outDir();
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      commitFile(dir, 'big.js', 'x\n', 'big change\n\n[pr-size-ok]');
      const mod = new PrSizeModule();
      assert.strictEqual(mod._hasOversizeBypass(dir, {}, { against: `--output=${path.join(out, 'PWN')}` }), false);
      assert.deepStrictEqual(wrote(out), [], 'git must not be given the option');
      assert.strictEqual(mod._hasOversizeBypass(dir, {}, { against: 'trunk' }), true, 'a real base finds the trailer (control)');
    } finally { cleanup(dir); cleanup(out); }
  });

  test('runner: a --since ref of --output=… is reported unsafe and writes nothing; HEAD~1 still resolves (control)', () => {
    const { GateTestRunner } = require('../src/core/runner');
    const dir = tmpRepo();
    const out = outDir();
    try {
      commitFile(dir, 'changed.js', 'x\n', 'change');
      const runner = new GateTestRunner({ projectRoot: dir, config: {} });
      const r = runner._resolveIncrementalFiles(`--output=${path.join(out, 'PWN')}`);
      assert.match(r.error, /unsafe ref ignored/);
      assert.deepStrictEqual(wrote(out), []);
      assert.deepStrictEqual(runner._resolveIncrementalFiles('HEAD~1').files.map((f) => path.basename(f)), ['changed.js']);
    } finally { cleanup(dir); cleanup(out); }
  });

  test('smart-suite-selector: a base of --output=… writes nothing; a real base lists the files (control)', () => {
    const { getChangedFiles } = require('../src/core/smart-suite-selector');
    const dir = tmpRepo();
    const out = outDir();
    try {
      git(dir, 'checkout', '-q', '-b', 'feature');
      commitFile(dir, 'feature.js', 'x\n', 'add');
      assert.deepStrictEqual(getChangedFiles(dir, `--output=${path.join(out, 'PWN')}`), []);
      assert.deepStrictEqual(wrote(out), []);
      assert.deepStrictEqual(getChangedFiles(dir, 'main'), ['feature.js']);
    } finally { cleanup(dir); cleanup(out); }
  });

  test('smart-suite-selector: an unsafe base is reported as ignored, never as "no diff" (control: a clean tree is "no diff")', () => {
    const { computeSmartSuite } = require('../src/core/smart-suite-selector');
    const dir = tmpRepo();
    try {
      assert.strictEqual(computeSmartSuite({ projectRoot: dir, base: '--output=x' }).selectionReason, 'unsafe-base-ignored');
      assert.strictEqual(computeSmartSuite({ projectRoot: dir, base: 'main' }).selectionReason, 'no-diff-detected');
    } finally { cleanup(dir); }
  });

  test('fake-fix-detector: --against of --output=… is ignored; the diff still comes from the fallbacks (control)', () => {
    const FakeFixDetector = require('../src/modules/fake-fix-detector');
    const dir = tmpRepo();
    const out = outDir();
    try {
      fs.writeFileSync(path.join(dir, 'README.md'), '# changed\n');
      const diff = new FakeFixDetector()._getDiff(dir, {}, { against: `--output=${path.join(out, 'PWN')}` });
      assert.deepStrictEqual(wrote(out), []);
      assert.match(diff, /\+# changed/);
    } finally { cleanup(dir); cleanup(out); }
  });

  test('resolveDiffBase: an option-shaped explicit ref or --since is skipped, a real one resolves (control)', () => {
    const { resolveDiffBase } = require('../src/core/diff-base');
    const dir = tmpRepo();
    const out = outDir();
    try {
      const bad = `--output=${path.join(out, 'PWN')}`;
      assert.strictEqual(resolveDiffBase({ projectRoot: dir, explicit: bad, env: {} }).source, 'local', 'falls past the unsafe ref to the automatic base');
      assert.strictEqual(resolveDiffBase({ projectRoot: dir, incrementalSince: bad, env: {} }).source, 'local');
      assert.strictEqual(resolveDiffBase({ projectRoot: dir, explicit: 'main', env: {} }).source, 'explicit');
      assert.deepStrictEqual(wrote(out), []);
    } finally { cleanup(dir); cleanup(out); }
  });

  test('verify-deploy: an option-shaped deployed or expected commit is never passed to git — NOT CHECKED, not a throw', () => {
    const { compare } = require('../src/core/verify-deploy');
    const out = outDir();
    try {
      const bad = `--output=${path.join(out, 'PWN')}`;
      for (const [deployed, expected] of [[bad, 'a'.repeat(40)], ['b'.repeat(40), bad]]) {
        const calls = [];
        const spy = (args) => { calls.push(args); throw new Error('no git here'); };
        const v = compare({ deployed, expected, git: spy });
        assert.strictEqual(v.state, 'unreachable');
        assert.match(v.message, /NOT CHECKED — unsafe ref ignored/);
        assert.deepStrictEqual(calls, [], 'git was never called');
      }
      // Control: two real shas still go to git and get a verdict.
      const calls = [];
      const v = compare({ deployed: 'b'.repeat(40), expected: 'a'.repeat(40), git: (args) => { calls.push(args); throw new Error('unknown'); } });
      assert.strictEqual(v.state, 'not-on-main');
      assert.ok(calls.length > 0);
      assert.deepStrictEqual(wrote(out), []);
    } finally { cleanup(out); }
  });

  test('readiness-probe: a live commit stamp of --output=… is NOT CHECKED, git never sees it', async () => {
    const { _checkDeployFreshness, _checkDeployDrift } = require('../src/core/readiness-probe');
    const out = outDir();
    try {
      const bad = `--output=${path.join(out, 'PWN')}`;
      const calls = [];
      const spy = (args) => { calls.push(args); throw new Error('no git here'); };
      assert.strictEqual(_checkDeployDrift(spy, bad), null);
      const fetchFn = async () => ({ status: 200, text: async () => JSON.stringify({ commit: bad, builtAt: new Date().toISOString() }) });
      const step = await _checkDeployFreshness(fetchFn, 'https://example.test', undefined, spy);
      assert.strictEqual(step.notChecked, true, JSON.stringify(step));
      assert.match(step.detail, /unsafe ref ignored/);
      assert.deepStrictEqual(calls, [], 'git was never called');
      assert.deepStrictEqual(wrote(out), []);
      // Control: a real stamp still reaches the adapter.
      const good = await _checkDeployFreshness(
        async () => ({ status: 200, text: async () => JSON.stringify({ commit: 'c'.repeat(40), builtAt: new Date().toISOString() }) }),
        'https://example.test', undefined, spy);
      assert.ok(good.name === 'deploy/fresh' && calls.length > 0, 'a real stamp is checked against git');
    } finally { cleanup(out); }
  });
});
