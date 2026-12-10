#!/usr/bin/env node
'use strict';
// Self-installing governance guardrails (GT-S.29). Run by the `prepare` script on `npm install`.
// Points core.hooksPath at .githooks (the fail-closed guardrail pre-push hook). It is a no-op that
// always exits 0 when not in a git checkout of this repo (npm-installed CLI, tarball, git
// dependency under node_modules, no git binary), so it can never fail an install.
const { spawnSync } = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const HOOKS_DIR = '.githooks';

function git(root, args) {
  return spawnSync('git', args, { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
}

function install(root = path.resolve(__dirname, '..')) {
  try {
    const hook = path.join(root, HOOKS_DIR, 'pre-push');
    // chmod is both the existence check and the use: no check-then-use window (ENOENT = no hook files).
    try { fs.chmodSync(hook, 0o755); } catch (err) {
      if (err && err.code === 'ENOENT') return { status: 'skipped', reason: 'no hook files' };
    }
    const top = git(root, ['rev-parse', '--show-toplevel']);
    if (top.error || top.status !== 0) return { status: 'skipped', reason: 'not a git checkout' };
    if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(root)) return { status: 'skipped', reason: 'not the repository root' };
    const set = git(root, ['config', 'core.hooksPath', HOOKS_DIR]);
    if (set.error || set.status !== 0) return { status: 'skipped', reason: 'git config failed' };
    return { status: 'installed', hooksPath: HOOKS_DIR };
  } catch (err) {
    return { status: 'skipped', reason: err && err.message ? err.message : 'unexpected error' };
  }
}

// Lifecycle runs (`prepare`, flagged with --prepare) must never touch stdout: `npm pack --json` and
// friends parse it. They also skip packing/publishing, CI and non-checkouts as a fast no-op.
function skipLifecycle(env = process.env, root = path.resolve(__dirname, '..')) {
  if (['pack', 'publish'].includes(env.npm_command)) return 'npm pack/publish';
  if (env.CI) return 'CI';
  if (!fs.existsSync(path.join(root, '.git'))) return 'not a git checkout';
  return null;
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const lifecycle = args.includes('--prepare');
  const rest = args.filter((a) => a !== '--prepare');
  const why = lifecycle ? skipLifecycle() : null;
  const r = why ? { status: 'skipped', reason: why } : install(rest[0] ? path.resolve(rest[0]) : undefined);
  const line = `[GateTest] guardrail hooks: ${r.status}${r.reason ? ` (${r.reason})` : ''}\n`;
  if (lifecycle) { if (!why) process.stderr.write(line); } else process.stdout.write(line);
  process.exit(0);
}

module.exports = { install, skipLifecycle };
