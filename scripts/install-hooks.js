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
    if (!fs.existsSync(path.join(root, HOOKS_DIR, 'pre-push'))) return { status: 'skipped', reason: 'no hook files' };
    const top = git(root, ['rev-parse', '--show-toplevel']);
    if (top.error || top.status !== 0) return { status: 'skipped', reason: 'not a git checkout' };
    if (fs.realpathSync(top.stdout.trim()) !== fs.realpathSync(root)) return { status: 'skipped', reason: 'not the repository root' };
    const set = git(root, ['config', 'core.hooksPath', HOOKS_DIR]);
    if (set.error || set.status !== 0) return { status: 'skipped', reason: 'git config failed' };
    try { fs.chmodSync(path.join(root, HOOKS_DIR, 'pre-push'), 0o755); } catch { /* best effort */ }
    return { status: 'installed', hooksPath: HOOKS_DIR };
  } catch (err) {
    return { status: 'skipped', reason: err && err.message ? err.message : 'unexpected error' };
  }
}

if (require.main === module) {
  const r = install(process.argv[2] ? path.resolve(process.argv[2]) : undefined);
  process.stdout.write(`[GateTest] guardrail hooks: ${r.status}${r.reason ? ` (${r.reason})` : ''}\n`);
  process.exit(0);
}

module.exports = { install };
