// =============================================================================
// HOSTED MODE HARDENING (GT-3.10) — defence in depth on the GT-3.7 guard
// =============================================================================
// 1. A newline or CR is a command separator to the shell; the guard used to
//    split on `\s+`, so `git status\ncurl evil` passed as one "git" command.
// 2. `git` with ANY arguments was allowed, so `git -c core.fsmonitor=x status`
//    ran a program of the caller's choosing.
// 3. The web/wp scan routes must declare `hosted: true` so a later change to
//    their workspace cannot drop the guard silently.
// Every refusal is paired with the nearby idiom that must stay allowed
// (Doctrine #3).
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { isAllowedHostedExec, isGitOnlyShell } = require('../src/core/hosted-mode.js');

describe('hosted mode: control characters in a shell string', () => {
  it('control pair: `git status` allowed, `git status\\ncurl x` refused', () => {
    assert.equal(isAllowedHostedExec('git status'), true);
    assert.equal(isAllowedHostedExec('git status\ncurl x'), false);
  });

  it('control pair: the same for CR, and for other control characters', () => {
    assert.equal(isAllowedHostedExec('git status'), true);
    assert.equal(isAllowedHostedExec('git status\rcurl x'), false);
    assert.equal(isAllowedHostedExec('git status\r\ncurl x'), false);
    assert.equal(isAllowedHostedExec('git status\0'), false);
    assert.equal(isAllowedHostedExec('git status\x0bcurl x'), false);
    assert.equal(isGitOnlyShell('git status\ncurl x'), false);
  });

  it('a tab between words is still just a separator; other shell syntax stays refused', () => {
    assert.equal(isAllowedHostedExec('git\tstatus'), true);
    assert.equal(isAllowedHostedExec('git diff --name-only HEAD~5 2>/dev/null || git diff --name-only HEAD 2>/dev/null'), true);
    for (const bad of ['git status; curl x', 'git status | sh', 'git status `id`', 'git status $(id)', 'git status && curl x',
      'git status || curl x', 'git status > /tmp/x', 'git status curl x', 'git status curl x']) {
      assert.equal(isAllowedHostedExec(bad), false, JSON.stringify(bad));
    }
  });
});

// The review of the first cut (a deny list) found bypasses that ran code on git
// 2.43. Each refused input below is one of them, verbatim, and each sits next to
// the legitimate shape it must not take down.
describe('hosted mode: git allow-list (argv and shell form)', () => {
  const ok = (cmd, args) => isAllowedHostedExec(cmd, args);

  it('control pair: `git status` allowed vs a value-taking global option hiding `-c` (--namespace, --super-prefix)', () => {
    assert.equal(ok('git status'), true);
    assert.equal(ok('git', ['status']), true);
    assert.equal(ok('git --namespace x -c core.fsmonitor=/p/hook.sh status'), false);
    assert.equal(ok('git', ['--namespace', 'x', '-c', 'core.fsmonitor=/p/hook.sh', 'status']), false);
    assert.equal(ok('git --super-prefix x -c core.fsmonitor=/p/hook.sh status'), false);
    assert.equal(ok('git', ['--super-prefix', 'x', '-c', 'core.fsmonitor=/p/hook.sh', 'status']), false);
  });

  it('control pair: -c / --config-env / --exec-path / --git-dir / --work-tree / global -C refused; allowed globals pass', () => {
    assert.equal(ok('git', ['--no-optional-locks', '--no-pager', '--literal-pathspecs', 'status', '--porcelain']), true);
    assert.equal(ok('git', ['-c', 'core.fsmonitor=x', 'status']), false);
    assert.equal(ok('git', ['-ccore.fsmonitor=x', 'status']), false);
    assert.equal(ok('git', ['--config-env=core.pager=EVIL', 'status']), false);
    assert.equal(ok('git', ['--config-env', 'core.pager=EVIL', 'status']), false);
    assert.equal(ok('git', ['--exec-path=/tmp/x', 'status']), false);
    assert.equal(ok('git', ['--git-dir=/etc', 'status']), false);
    assert.equal(ok('git', ['--work-tree=/etc', 'status']), false);
    assert.equal(ok('git', ['-C', '/etc', 'status']), false);
    assert.equal(ok('git', ['-C', '..', 'diff', '--numstat']), false);
    assert.equal(ok('git', ['status']), true);
  });

  it('control pair: -C after the subcommand is copy detection (pr-size) and stays allowed vs `git diff --output=x`', () => {
    assert.equal(ok('git diff --numstat -C'), true);
    assert.equal(ok('git', ['diff', '--numstat', '-C', 'HEAD~1', 'HEAD']), true);
    assert.equal(ok('git diff --output=x'), false);
  });

  it('control pair: subcommands outside the allow-list refused (config, clone, submodule foreach, difftool, grep -O)', () => {
    assert.equal(ok('git status'), true);
    assert.equal(ok('git config core.fsmonitor /p/hook.sh && git status'), false);
    assert.equal(ok('git', ['config', 'core.fsmonitor', '/p/hook.sh']), false);
    assert.equal(ok('git', ['config', '--get', 'remote.origin.url']), false);
    assert.equal(ok('git clone -c core.sshCommand=x https://example.com/r.git'), false);
    assert.equal(ok('git', ['clone', '-c', 'core.sshCommand=x', 'https://example.com/r.git']), false);
    assert.equal(ok('git submodule foreach id'), false);
    assert.equal(ok('git difftool'), false);
    assert.equal(ok('git grep -O/bin/sh foo'), false);
    assert.equal(ok('git', ['grep', '-O/bin/sh', 'foo']), false);
    assert.equal(ok('git'), false);
    assert.equal(ok('git', []), false);
    assert.equal(ok('git', ['--no-pager']), false);
  });

  it('control pair: transport syntax refused (`git ls-remote ext::sh`, argv `ext::sh -c id`), a plain ref allowed', () => {
    assert.equal(ok('git', ['rev-list', '--count', 'HEAD']), true);
    assert.equal(ok('git ls-remote ext::sh'), false);
    assert.equal(ok('git', ['ls-remote', 'ext::sh -c id']), false);
    // `::` is refused even inside an otherwise-allowed subcommand, before or after `--`.
    assert.equal(ok('git', ['log', 'ext::sh -c id']), false);
    assert.equal(ok('git', ['log', '--', 'ext::sh']), false);
    assert.equal(ok('git log ext::sh'), false);
  });

  it('control pair: option abbreviations never match (--upload-p=, --upload-p, -u, --exe=)', () => {
    assert.equal(ok('git diff --name-only'), true);
    assert.equal(ok('git ls-remote --upload-p=/p/up.sh .'), false);
    assert.equal(ok('git', ['ls-remote', '--upload-p=/p/up.sh', '.']), false);
    assert.equal(ok('git fetch --upload-p /bin/echo .'), false);
    assert.equal(ok('git ls-remote -u /bin/echo .'), false);
    assert.equal(ok('git archive --remote=. --exe=/p/up.sh HEAD'), false);
    // Abbreviations inside an allowed subcommand do not match either.
    assert.equal(ok('git diff --name-o'), false);
    assert.equal(ok('git diff --numst'), false);
    assert.equal(ok('git diff --unif=3'), false);
    assert.equal(ok('git diff --unified=3'), true);
  });

  it('control pair: file writes and external programs refused (--output, --ext-diff, --textconv)', () => {
    assert.equal(ok('git log --format=%s'), true);
    assert.equal(ok('git diff --output=/any/path HEAD'), false);
    assert.equal(ok('git log --output=/any/path'), false);
    assert.equal(ok('git', ['diff', '--output', '/any/path', 'HEAD']), false);
    assert.equal(ok('git', ['diff', '--output=/any/path', 'HEAD']), false);
    assert.equal(ok('git diff --ext-diff HEAD'), false);
    assert.equal(ok('git diff --textconv HEAD'), false);
    assert.equal(ok('git', ['show', '--textconv', 'HEAD']), false);
    assert.equal(ok('git', ['diff', '--no-ext-diff', 'HEAD']), true);
  });

  it('control pair: a positional starting with `-` is refused outside `--`, allowed after it', () => {
    assert.equal(ok('git', ['ls-files', '--error-unmatch', '--', '.env']), true);
    assert.equal(ok('git', ['ls-files', '--error-unmatch', '--', '--output=x']), true);
    assert.equal(ok('git', ['ls-files', '--error-unmatch', '--output=x']), false);
    assert.equal(ok('git', ['log', '-p', 'HEAD']), false);
    assert.equal(ok('git', ['log', '-n', '1', 'HEAD']), true);
  });

  it('control pair: `2>/dev/null` stripped only as a whole word (`2>/dev/nullx` refused)', () => {
    assert.equal(ok('git status 2>/dev/null'), true);
    assert.equal(ok('git status 2>&1'), true);
    assert.equal(ok('git status 2>/dev/nullx'), false);
    assert.equal(ok('git status 2>&1x'), false);
    assert.equal(ok('git status2>/dev/null'), false);
    assert.equal(ok('git status 2> /dev/null'), false);
  });

  it('control pair: each ||/&& segment gets the same check', () => {
    assert.equal(ok('git status || git diff --name-only'), true);
    assert.equal(ok('git status || git -c core.pager=x log'), false);
    assert.equal(ok('git status && git config core.fsmonitor x'), false);
    assert.equal(ok('git status || git log --output=/x'), false);
    assert.equal(ok('git status ||'), false);
  });

  it('control pair: trimming and splitting are ASCII-only (NBSP and other Unicode spaces do not separate words)', () => {
    assert.equal(ok(' git status '), true);
    assert.equal(ok(' git status'), false);
    assert.equal(ok('git status '), false);
    assert.equal(ok('git status'), false);
    assert.equal(ok(' git status'), false);
    assert.equal(ok('git status 　|| git status'), false);
    assert.equal(ok('﻿git status'), false);
  });

  it('git argv with a non-string or empty argument is refused; node --check and other programs unchanged', () => {
    assert.equal(ok('git', ['status', 42]), false);
    assert.equal(ok('git', ['status', '']), false);
    assert.equal(ok('git', 'status'), false);
    assert.equal(ok('node', ['--check', 'a.js']), true);
    // control pair: anything after the file, or an option where the file goes, is refused
    assert.equal(ok('node', ['--check', 'a.js', '--require', 'evil.js']), false);
    assert.equal(ok('node', ['--check', '--import=evil.mjs']), false);
    assert.equal(ok('node', ['--check']), false);
    assert.equal(ok('npx', ['tsc']), false);
  });

  it('every git call shape the modules use still passes', () => {
    // Guarded calls (src/modules via _exec / _execFile): pr-size, fake-fix-detector,
    // secrets, security, ai-review. Then the read-only shapes other modules and
    // core use directly, so moving them behind the guard later is a one-line change.
    const shapes = [
      ['rev-parse', 'HEAD'],
      ['diff', '--numstat', '-C', 'abc123..HEAD'],
      ['diff', '--numstat', '-C', 'main...HEAD'],
      ['diff', '--numstat', '-C', '--cached'],
      ['diff', '--numstat', '-C'],
      ['diff', '--numstat', '-C', 'HEAD~1', 'HEAD'],
      ['diff', '--unified=3', 'abc123..HEAD', '--', '.'],
      ['diff', '--unified=3', '--cached', '--', '.'],
      ['diff', '--unified=3', '--', '.'],
      ['diff', '--unified=3', 'HEAD~1', 'HEAD', '--', '.'],
      ['diff', '--name-only', 'HEAD~5'],
      ['diff', '--name-only', '--staged'],
      ['diff', '--name-only', '--cached', '--diff-filter=ACMR'],
      ['diff', '--stat', 'HEAD~1..HEAD'],
      ['log', '--format=%s', 'abc..HEAD', '--', 'src/a.js'],
      ['log', '--format=%H%x09%s', 'abc..HEAD'],
      ['log', '--format=%H', '--follow', '-n', '5', '--', 'src/a.js'],
      ['log', '--format=%B', '-n', '1'],
      ['diff-tree', '--no-commit-id', '-r', '--name-only', 'abc123'],
      ['check-ignore', '-q', '--', 'a/b.env'],
      ['ls-files', '--error-unmatch', '--', '.env'],
      ['merge-base', 'HEAD', 'HEAD~1'],
      ['rev-parse', '--verify', '--quiet', 'HEAD~1^{commit}'],
      ['rev-parse', '--is-inside-work-tree'],
      ['rev-parse', '--abbrev-ref', 'HEAD'],
      ['rev-parse', '--short=7', 'HEAD'],
      ['rev-list', '--max-count=50', 'HEAD'],
      ['--no-optional-locks', 'status', '--porcelain', '--untracked-files=no'],
      ['status', '--porcelain', '--', '.', ':(exclude).gatetest'],
      ['show', '--name-only', '--format=', 'abc123'],
      ['show', '--numstat', '--format=', 'abc123'],
    ];
    for (const args of shapes) assert.equal(isAllowedHostedExec('git', args), true, args.join(' '));
    for (const cmd of [
      'git diff --name-only HEAD~5 2>/dev/null || git diff --name-only HEAD 2>/dev/null',
      'git diff HEAD~1..HEAD',
      'git diff --staged',
      'git diff HEAD',
      'git log --format=%B -n 1',
      'git rev-parse --verify --quiet HEAD~1',
    ]) {
      assert.equal(isAllowedHostedExec(cmd), true, cmd);
    }
  });
});

describe('hosted mode: the web and wp scan routes declare it', () => {
  const routes = [
    'website/app/api/web/scan/route.ts',
    'website/app/api/web/scan/stream/route.ts',
    'website/app/api/wp/scan/route.ts',
    'website/app/api/wp/scan/stream/route.ts',
  ];
  for (const rel of routes) {
    it(`${rel} constructs GateTest with hosted: true`, () => {
      const src = fs.readFileSync(path.join(__dirname, '..', rel), 'utf8');
      const m = src.match(/new GateTest\(workspace,\s*\{[\s\S]*?\n\s*(?:onProgress|\}\))/);
      assert.ok(m, 'route constructs GateTest(workspace, {...})');
      assert.match(m[0], /\bhosted:\s*true\b/, 'the options object must set hosted: true');
    });
  }

  it('control: a GateTest construction without hosted is detected by the same probe', () => {
    const bad = 'const gt = new GateTest(workspace, {\n  silent: true,\n  onProgress: () => {},\n});';
    const m = bad.match(/new GateTest\(workspace,\s*\{[\s\S]*?\n\s*(?:onProgress|\}\))/);
    assert.ok(m);
    assert.doesNotMatch(m[0], /\bhosted:\s*true\b/);
  });
});
