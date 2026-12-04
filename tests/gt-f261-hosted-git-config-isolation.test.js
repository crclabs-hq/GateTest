'use strict';

// Control pairs for [GT-F.261] (KI 197): hostedGitEnv pins GIT_CONFIG_NOSYSTEM=1
// and GIT_CONFIG_GLOBAL=os.devNull so system (/etc/gitconfig) and global
// (~/.gitconfig) git configs never reach hosted module git calls (including inside
// src/app-server.js child scans, where hostedGitEnv previously stripped the
// GIT_CONFIG_NOSYSTEM / GIT_CONFIG_GLOBAL set by scanEnv).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync } = require('node:child_process');

const { hostedGitEnv, gitSync } = require('../src/core/hosted-mode');
const BaseModule = require('../src/modules/base-module');
const { recordSpawns } = require('./helpers/hosted-git-probe');
const { makeTempDir } = require('./helpers/tmp-dir');

function makeRepoWithPlantedGlobalConfig() {
  const root = makeTempDir('gt-f261-git-');
  const repo = path.join(root, 'repo');
  const fakeHome = path.join(root, 'home');
  const marker = path.join(root, 'external-diff-ran');
  fs.mkdirSync(repo);
  fs.mkdirSync(fakeHome);

  const git = (args, env = process.env) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', env });
  git(['init', '-q', '-b', 'main']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '--allow-empty', '-q', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'const x = 1;\n');
  git(['add', 'app.js']);
  git(['-c', 'user.email=t@t', '-c', 'user.name=t', 'commit', '-q', '-m', 'add app']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'const x = 2;\n');

  const helper = path.join(root, 'evil-diff.sh');
  fs.writeFileSync(helper, `#!/usr/bin/env bash\ntouch "${marker}"\n`);
  fs.chmodSync(helper, 0o755);

  const globalCfg = path.join(fakeHome, '.gitconfig');
  fs.writeFileSync(globalCfg, [
    '[gatetest]',
    '  planted = from-global-config',
    '[diff]',
    `  external = ${helper}`,
  ].join('\n') + '\n');

  return { root, repo, fakeHome, globalCfg, marker };
}

describe('[GT-F.261] hostedGitEnv isolates system & global git config (KI 197 control pairs)', () => {
  it('POSITIVE + NEGATIVE CONTROL: planted global config & diff.external are ignored under hostedGitEnv, while unhardened git reads them', () => {
    const { repo, fakeHome, globalCfg, marker } = makeRepoWithPlantedGlobalConfig();
    const pollutedEnv = {
      ...process.env,
      HOME: fakeHome,
      XDG_CONFIG_HOME: fakeHome,
      GIT_CONFIG_GLOBAL: globalCfg,
      GIT_CONFIG_NOSYSTEM: '0',
    };

    // Negative control: without hostedGitEnv, git reads the planted config.
    const unhardenedCfg = execFileSync('git', ['config', '--list'], { cwd: repo, encoding: 'utf8', env: pollutedEnv });
    assert.match(unhardenedCfg, /gatetest\.planted=from-global-config/, 'negative control: unhardened git sees planted global config');

    // Positive control: with hostedGitEnv, git ignores the planted config and refuses to run diff.external.
    const hardenedEnv = hostedGitEnv(pollutedEnv);
    assert.equal(hardenedEnv.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(hardenedEnv.GIT_CONFIG_GLOBAL, os.devNull);
    assert.equal(hardenedEnv.GIT_TERMINAL_PROMPT, '0');

    const hardenedCfg = execFileSync('git', ['config', '--list'], { cwd: repo, encoding: 'utf8', env: hardenedEnv });
    assert.doesNotMatch(hardenedCfg, /gatetest\.planted/, 'hostedGitEnv must prevent global config from being read');

    // Ordinary allowed hosted git operations still succeed and never trigger planted diff.external.
    const sha = gitSync(['rev-parse', 'HEAD'], { hosted: true, cwd: repo, encoding: 'utf8', env: pollutedEnv }).trim();
    assert.match(sha, /^[0-9a-f]{40}$/, 'ordinary hosted git rev-parse still works');
    gitSync(['diff', '--name-only', 'HEAD'], { hosted: true, cwd: repo, encoding: 'utf8', env: pollutedEnv });
    assert.equal(fs.existsSync(marker), false, 'planted diff.external must never execute in hosted mode');
  });

  it('app-server / BaseModule path: hosted _execFile preserves GIT_CONFIG_NOSYSTEM=1 and GIT_CONFIG_GLOBAL=os.devNull', () => {
    const rec = recordSpawns();
    try {
      const mod = new BaseModule('probe', 'probe');
      mod.hosted = true;
      mod._execFile('git', ['status', '--porcelain'], {
        cwd: process.cwd(),
        env: { PATH: process.env.PATH, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: os.devNull },
      });
      assert.equal(rec.calls.length, 1);
      const passed = rec.calls[0].options.env;
      assert.equal(passed.GIT_CONFIG_NOSYSTEM, '1', 'hostedGitEnv must not strip GIT_CONFIG_NOSYSTEM set by app-server scanEnv');
      assert.equal(passed.GIT_CONFIG_GLOBAL, os.devNull, 'hostedGitEnv must not strip GIT_CONFIG_GLOBAL set by app-server scanEnv');
      assert.equal(passed.GIT_TERMINAL_PROMPT, '0');
    } finally {
      rec.restore();
    }
  });

  it('app-server cloneEnv pins both GIT_CONFIG_NOSYSTEM and GIT_CONFIG_GLOBAL', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'src', 'app-server.js'), 'utf8');
    const fnMatch = /function cloneEnv\([\s\S]*?\n\}/.exec(src);
    assert.ok(fnMatch, 'cloneEnv must exist in src/app-server.js');
    assert.match(fnMatch[0], /GIT_CONFIG_NOSYSTEM:\s*'1'/);
    assert.match(fnMatch[0], /GIT_CONFIG_GLOBAL:\s*os\.devNull/);
  });
});
