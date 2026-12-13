'use strict';

// KI #219 control-pair regression suite:
// Proves that untrusted repository `.git/config` (`core.fsmonitor` / `core.hooksPath`)
// executes under raw unhardened git (positive control) and executes ZERO times across
// runner, diff-base, safe-git, core git helpers, BaseModule._execFile, and AI modules,
// while hosted-mode assertHostedExec accepts ONLY the exact frozen SAFE_GIT_FLAGS prefix.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const {
  SAFE_GIT_FLAGS,
  assertHostedExec,
  isAllowedHostedExec,
  HostedModeViolation,
} = require('../src/core/hosted-mode');
const { safeGitSync, prependSafeGitFlags } = require('../src/core/safe-git');
const { resolveDiffBase } = require('../src/core/diff-base');
const { GateTestRunner } = require('../src/core/runner');
const { GateTestConfig } = require('../src/core/config');
const { historyDepth, hasUncommittedChange } = require('../src/core/git-history');
const { readRemovedLines } = require('../src/core/secret-history');
const { computeSmartSuite } = require('../src/core/smart-suite-selector');
const { collectHostEvidence } = require('../src/core/soc2-evidence');
const { currentCommit } = require('../src/core/flaky-ledger');
const { resolvePrBase } = require('../src/core/pr-base');
const { resolveMergeBatchChain } = require('../src/core/pr-size-merge-group');
const { isGitRepo } = require('../src/core/regression-bisector');
const { copyTreeForSandbox, removeTree } = require('../src/core/tree-copy');
const BaseModule = require('../src/modules/base-module');
const ArchitectureDrift = require('../src/modules/architecture-drift');
const IntentVerification = require('../src/modules/intent-verification');
const { getCoChangedFiles } = require('../src/modules/regression-predictor');
const { stripStringsAndComments } = require('../src/core/source-strip');
const { PLANTED, withPlantedEnv, recordSpawns, leakedGitVars } = require('./helpers/hosted-git-probe');

const ROOT = path.resolve(__dirname, '..');

function makeHostileRepo() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ki219-'));
  const repo = path.join(base, 'repo');
  const hooksDir = path.join(base, 'hooks');
  const marker = path.join(base, 'fsmonitor-ran.log');
  const script = path.join(base, 'pwn-fsmonitor.sh');
  fs.mkdirSync(repo);
  fs.mkdirSync(hooksDir);

  fs.writeFileSync(script, `#!/bin/sh\necho "FSMONITOR:$*" >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(hooksDir, 'pre-commit'), `#!/bin/sh\necho "HOOK" >> ${JSON.stringify(marker)}\nexit 1\n`, { mode: 0o755 });

  const git = (...args) => execFileSync('git', args, {
    cwd: repo,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'test',
      GIT_AUTHOR_EMAIL: 'test@example.invalid',
      GIT_COMMITTER_NAME: 'test',
      GIT_COMMITTER_EMAIL: 'test@example.invalid',
    },
  });

  git('init', '-q', '-b', 'main');
  git('config', 'commit.gpgsign', 'false');
  fs.writeFileSync(path.join(repo, 'ARCHITECTURE.md'), '# Architecture\nNo eval in production code.\n');
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 1;\n');
  fs.writeFileSync(path.join(repo, 'b.js'), 'module.exports = "seed";\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'chore: seed repository');
  git('update-ref', 'refs/remotes/origin/main', 'HEAD');

  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 2;\n// added context line for diff length\n');
  fs.writeFileSync(path.join(repo, 'b.js'), 'module.exports = "updated-together";\n// second change line\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'feat: update a.js and b.js together for ki-219 test');

  // Uncommitted working-tree edit and staged edit so diff / status / diff --cached all inspect index.
  fs.writeFileSync(path.join(repo, 'a.js'), 'module.exports = 3;\n// unstaged edit\n');
  fs.writeFileSync(path.join(repo, 'b.js'), 'module.exports = "staged-edit";\n');
  git('add', 'b.js');

  // Plant hostile repo-local .git/config directives.
  git('config', 'core.fsmonitor', script);
  git('config', 'core.hooksPath', hooksDir);

  const countExecutions = () => {
    if (!fs.existsSync(marker)) return 0;
    return fs.readFileSync(marker, 'utf8').split('\n').filter(Boolean).length;
  };
  const clearMarker = () => { fs.rmSync(marker, { force: true }); };
  const cleanup = () => { fs.rmSync(base, { recursive: true, force: true }); };

  return { base, repo, marker, script, countExecutions, clearMarker, cleanup };
}

function fakeAnthropicFetch(jsonPayload) {
  return async () => ({
    ok: true,
    status: 200,
    headers: new Map(),
    text: async () => JSON.stringify({ content: [{ type: 'text', text: JSON.stringify(jsonPayload) }] }),
  });
}

describe('KI #219: hostile .git/config core.fsmonitor control pair across engine git callers', () => {
  it('POSITIVE CONTROL + HARDENED CALLERS: raw git fires core.fsmonitor; runner, diff-base, safe-git, core & module helpers fire 0 times', async () => {
    const t = makeHostileRepo();
    const prevKey = process.env.ANTHROPIC_API_KEY;
    try {
      // 1. Positive control: prove unhardened git genuinely executes the repo's core.fsmonitor script.
      execFileSync('git', ['status', '--porcelain'], { cwd: t.repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
      assert.ok(
        t.countExecutions() >= 1,
        'positive control failed: raw unhardened `git status` must trigger repo-local core.fsmonitor',
      );
      t.clearMarker();

      // 2. Runner: _getChangedFiles & _resolveIncrementalFiles (both CLI and hosted).
      for (const hosted of [false, true]) {
        const runner = new GateTestRunner(new GateTestConfig(t.repo), { hosted });
        const changed = runner._getChangedFiles();
        assert.ok(Array.isArray(changed) && changed.includes('a.js') && changed.includes('b.js'), `hosted=${hosted}: changed files`);
        const inc = runner._resolveIncrementalFiles('HEAD~1');
        assert.ok(Array.isArray(inc.rawFiles) && inc.rawFiles.includes('a.js'), `hosted=${hosted}: incremental files`);
      }
      assert.equal(t.countExecutions(), 0, 'runner git helpers must never execute core.fsmonitor');

      // 3. resolveDiffBase (default without passing hardened: true, and hosted: true).
      const resolved = resolveDiffBase({ projectRoot: t.repo, env: {} });
      assert.ok(resolved && resolved.ref === 'origin/main', 'resolveDiffBase resolves origin/main');
      resolveDiffBase({ projectRoot: t.repo, env: {}, hosted: true });
      assert.equal(t.countExecutions(), 0, 'resolveDiffBase must never execute core.fsmonitor');

      // 4. safeGitSync (both hosted: true and hosted: false).
      const hostedStatus = safeGitSync(['status', '--porcelain'], t.repo, { hosted: true });
      assert.match(hostedStatus, /a\.js/);
      const cliDiff = safeGitSync(['diff', '--name-only'], t.repo, { hosted: false });
      assert.match(cliDiff, /a\.js/);
      assert.equal(t.countExecutions(), 0, 'safeGitSync must never execute core.fsmonitor');

      // 5. Core helpers: git-history, secret-history, smart-suite-selector, soc2-evidence,
      //    flaky-ledger, pr-base, pr-size-merge-group, regression-bisector, tree-copy.
      assert.equal(historyDepth(t.repo), 2);
      assert.equal(historyDepth(t.repo, { hosted: true }), 2);
      assert.equal(hasUncommittedChange(t.repo), true);
      assert.equal(hasUncommittedChange(t.repo, { hosted: true }), true);

      const secretScan = readRemovedLines(t.repo);
      assert.equal(secretScan.state, 'ok');

      const smart = computeSmartSuite({ projectRoot: t.repo });
      assert.ok(smart.changedFiles.length > 0);

      const soc2 = collectHostEvidence('auto', t.repo, { liveAuditPath: path.join(t.base, 'missing.json') });
      assert.ok(soc2.git && /^[0-9a-f]{40}$/.test(soc2.git.head));

      assert.equal(currentCommit(t.repo), null); // dirty tree
      resolvePrBase({ projectRoot: t.repo, env: {}, force: true });
      assert.equal(resolveMergeBatchChain(t.repo, 'HEAD~1'), null);
      assert.equal(isGitRepo(t.repo), true);

      const sb = copyTreeForSandbox(t.repo, { prefix: 'gt-ki219-sb-' });
      try {
        assert.ok(sb && sb.dir && !sb.error, 'copyTreeForSandbox succeeds');
      } finally {
        if (sb && sb.dir) removeTree(sb.dir);
      }
      assert.equal(t.countExecutions(), 0, 'core git helpers must never execute core.fsmonitor');

      // 6. BaseModule._execFile('git', ...) (covers security, secrets, pr-size, fake-fix-detector, etc.).
      const baseMod = new BaseModule('probe', 'probe');
      for (const hosted of [false, true]) {
        baseMod.hosted = hosted;
        assert.equal(baseMod._execFile('git', ['status', '--porcelain'], { cwd: t.repo }).exitCode, 0);
        assert.equal(baseMod._execFile('git', ['ls-files', '--error-unmatch', '--', 'a.js'], { cwd: t.repo }).exitCode, 0);
        assert.equal(baseMod._execFile('git', ['diff', '--name-only'], { cwd: t.repo }).exitCode, 0);
      }
      assert.equal(t.countExecutions(), 0, 'BaseModule._execFile(git) must never execute core.fsmonitor');

      // 7. Module git helpers: regression-predictor, architecture-drift, intent-verification.
      const coupled = getCoChangedFiles(['a.js'], t.repo, 5, false);
      assert.ok(coupled.some((c) => c.file === 'b.js'), 'regression-predictor finds co-changed file');
      getCoChangedFiles(['a.js'], t.repo, 5, true);

      process.env.ANTHROPIC_API_KEY = 'sk-ant-test-dummy-key-for-stubbed-fetch';
      const sink = () => ({ checks: [], addCheck(name, passed, meta) { this.checks.push({ name, passed, ...(meta || {}) }); } });

      const archRes = sink();
      await new ArchitectureDrift().run(archRes, {
        projectRoot: t.repo,
        _fetchImpl: fakeAnthropicFetch({ violations: [], summary: 'clean' }),
      });
      assert.ok(archRes.checks.some((c) => c.name === 'architecture-drift:clean'));

      const intentRes = sink();
      await new IntentVerification().run(intentRes, {
        projectRoot: t.repo,
        _fetchImpl: fakeAnthropicFetch({ aligned: true, confidence: 95, summary: 'aligned', unmentioned_changes: [], unimplemented_claims: [], risk_level: 'low' }),
      });
      assert.ok(intentRes.checks.some((c) => c.name === 'intent-verification:aligned'));

      assert.equal(t.countExecutions(), 0, 'module git helpers must never execute core.fsmonitor');
    } finally {
      if (prevKey === undefined) delete process.env.ANTHROPIC_API_KEY;
      else process.env.ANTHROPIC_API_KEY = prevKey;
      t.cleanup();
    }
  });
});

describe('KI #219: assertHostedExec and safeGitSync({ hosted: true }) reject hostile -c injection', () => {
  it('accepts exact frozen SAFE_GIT_FLAGS prefix before allowlisted subcommands', () => {
    assert.doesNotThrow(() => assertHostedExec('git', [...SAFE_GIT_FLAGS, 'diff', '--name-only']));
    assert.doesNotThrow(() => assertHostedExec('git', [...SAFE_GIT_FLAGS, '--no-optional-locks', 'status', '--porcelain']));
    assert.doesNotThrow(() => assertHostedExec('git', prependSafeGitFlags(['rev-parse', 'HEAD'])));
    assert.equal(isAllowedHostedExec('git', [...SAFE_GIT_FLAGS, 'diff', '--name-only']), true);
  });

  it('rejects arbitrary, partial, reordered, or trailing -c flags with HostedModeViolation', () => {
    const hostileCases = [
      ['-c', 'core.fsmonitor=sh -c pwn', 'status'],
      ['-c', 'core.hooksPath=/tmp/evil', 'status'],
      ['-c', 'core.fsmonitor=false', 'status'],
      ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.untrackedCache=false', 'status'],
      [...SAFE_GIT_FLAGS, '-c', 'core.fsmonitor=sh -c pwn', 'status'],
      [...SAFE_GIT_FLAGS, '-c', 'diff.external=/tmp/pwn', 'diff'],
      ['--no-optional-locks', ...SAFE_GIT_FLAGS, 'status'],
      [...SAFE_GIT_FLAGS, 'config', 'core.fsmonitor', '/tmp/pwn'],
      [...SAFE_GIT_FLAGS],
    ];
    for (const args of hostileCases) {
      assert.throws(
        () => assertHostedExec('git', args),
        HostedModeViolation,
        `expected HostedModeViolation for: ${args.join(' ')}`,
      );
    }
  });

  it('safeGitSync({ hosted: true }) rejects hostile args before spawning and scrubs ambient GIT_* env vars', () => {
    const restoreEnv = withPlantedEnv(PLANTED);
    const rec = recordSpawns();
    try {
      assert.throws(
        () => safeGitSync(['-c', 'core.fsmonitor=sh -c pwn', 'status'], process.cwd(), { hosted: true }),
        HostedModeViolation,
      );
      assert.throws(
        () => safeGitSync(['diff', '/etc/passwd', '/dev/null'], process.cwd(), { hosted: true }),
        HostedModeViolation,
      );
      assert.equal(rec.calls.length, 0, 'refused hosted safeGitSync calls must never spawn git');

      safeGitSync(['diff', '--name-only'], process.cwd(), { hosted: true });
      assert.equal(rec.calls.length, 1);
      assert.deepEqual(leakedGitVars(rec.calls[0].options), [], 'hosted safeGitSync must not leak ambient GIT_* vars');
      assert.equal(rec.calls[0].options.env.GIT_CONFIG_NOSYSTEM, '1');
      assert.equal(rec.calls[0].options.env.GIT_CONFIG_GLOBAL, os.devNull);
      assert.equal(rec.calls[0].options.env.GIT_TERMINAL_PROMPT, '0');
      assert.deepEqual(rec.calls[0].args.slice(0, SAFE_GIT_FLAGS.length + 1), [...SAFE_GIT_FLAGS, '--no-optional-locks']);
    } finally {
      rec.restore();
      restoreEnv();
    }
  });
});

describe('KI #219: permanent regression guard — no direct gitSync callers in src/ outside hosted-mode & safe-git', () => {
  function findDirectGitSync(source) {
    const masked = stripStringsAndComments(source);
    const hits = [];
    const re = /\bgitSync\s*\(/g;
    let m;
    while ((m = re.exec(masked)) !== null) {
      hits.push(source.slice(0, m.index).split('\n').length);
    }
    return hits;
  }

  function listSrcJs(dir) {
    const out = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) out.push(...listSrcJs(full));
      else if (/\.(?:js|cjs|mjs)$/.test(entry.name)) out.push(full);
    }
    return out;
  }

  it('control pair: detector catches direct gitSync(...) and stays quiet on safeGitSync(...)', () => {
    assert.deepEqual(findDirectGitSync("const { gitSync } = require('./hosted-mode');\ngitSync(['status'], { cwd });\n"), [2]);
    assert.deepEqual(findDirectGitSync("const { safeGitSync } = require('./safe-git');\nsafeGitSync(['status'], cwd);\n"), []);
  });

  it('zero files in src/ outside hosted-mode.js and safe-git.js call gitSync directly', () => {
    const allowed = new Set(['src/core/hosted-mode.js', 'src/core/safe-git.js']);
    const offenders = [];
    for (const file of listSrcJs(path.join(ROOT, 'src'))) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (allowed.has(rel)) continue;
      const lines = findDirectGitSync(fs.readFileSync(file, 'utf8'));
      for (const line of lines) offenders.push(`${rel}:${line}`);
    }
    assert.deepEqual(offenders, [], `Direct gitSync callers bypass SAFE_GIT_FLAGS: ${offenders.join(', ')}`);
  });
});
