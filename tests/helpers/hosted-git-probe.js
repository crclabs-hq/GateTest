// Shared by tests/hosted-git-guard.test.js and tests/hosted-git-routing.test.js
// (GT-3.11): plant GIT_* variables in process.env, and record what a spawn is
// given instead of running it, so a test can assert on the env actually passed.
'use strict';

const childProcess = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const PLANTED = {
  GIT_EXTERNAL_DIFF: '/tmp/planted-external-diff',
  GIT_SSH_COMMAND: 'sh -c "touch /tmp/planted-ssh"',
  GIT_CONFIG_COUNT: '1',
  GIT_CONFIG_KEY_0: 'core.fsmonitor',
  GIT_CONFIG_VALUE_0: '/tmp/planted-hook',
  GIT_DIR: '/tmp/planted-git-dir',
  GIT_WORK_TREE: '/tmp/planted-work-tree',
};

function tmp(prefix) { return fs.mkdtempSync(path.join(os.tmpdir(), prefix)); }
function rm(dir) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* best effort */ } }

/** Plant the variables in process.env for one test; the returned fn restores them exactly. */
function withPlantedEnv(vars) {
  const saved = {};
  for (const [k, v] of Object.entries(vars)) { saved[k] = process.env[k]; process.env[k] = v; }
  return () => {
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  };
}

/** Replace child_process.execFileSync / execSync with recorders; `restore()` puts the real ones back. */
function recordSpawns() {
  const calls = [];
  const real = { execFileSync: childProcess.execFileSync, execSync: childProcess.execSync };
  childProcess.execFileSync = (file, args, options) => { calls.push({ file, args, options: options || {} }); return ''; };
  childProcess.execSync = (command, options) => { calls.push({ file: command, args: undefined, options: options || {} }); return ''; };
  return { calls, restore() { childProcess.execFileSync = real.execFileSync; childProcess.execSync = real.execSync; } };
}

/** Env keys a hosted child must not carry: any GIT_* except the one variable we set ourselves. */
function leakedGitVars(options) {
  return Object.keys((options && options.env) || {}).filter((k) => /^git_/i.test(k) && k !== 'GIT_TERMINAL_PROMPT');
}

module.exports = { PLANTED, tmp, rm, withPlantedEnv, recordSpawns, leakedGitVars };
