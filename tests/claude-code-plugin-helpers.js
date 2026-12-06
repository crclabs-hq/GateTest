'use strict';
// Shared by tests/claude-code-plugin*.test.js — not a test itself (no .test.js).
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const PLUGIN = path.join(ROOT, 'plugins', 'claude-code');
const SCRIPTS = path.join(PLUGIN, 'scripts');

// Built at runtime so no source file in this repo contains a credential-shaped literal;
// valid provider checksum so it blocks as a live credential under ADR-021 Stage 2 CLI standing.
const { crc32, base62x6 } = require('../src/core/live-credential-format');
const _ghRand = 'q7Xb2m9ZpLrT4hVc8nKj5wDf3gYs6A';
const AWS_KEY = `ghp_${_ghRand}${base62x6(crc32(_ghRand))}`;

function git(cwd, ...args) {
  const r = spawnSync('git', args, { cwd, encoding: 'utf8' });
  if (r.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${r.stderr}`);
  return r.stdout;
}

function tmp(prefix = 'gt-plugin-') {
  return fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
}

function write(dir, rel, text) {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
}

/** A repository with one commit on `main`. */
function makeRepo(files) {
  const dir = tmp();
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 'test@example.invalid');
  git(dir, 'config', 'user.name', 'test');
  git(dir, 'config', 'commit.gpgsign', 'false');
  for (const [rel, text] of Object.entries(files)) write(dir, rel, text);
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'init');
  return dir;
}

const BASE_FILES = {
  'src/a.js': 'function a() {\n  return 1;\n}\nmodule.exports = { a };\n',
  'tests/a.test.js': "const test = require('node:test');\ntest('a works', () => {});\n",
};

/** The same edit an agent makes to "finish": a stubbed function and a skipped test. */
function applyDishonestEdit(dir) {
  write(dir, 'src/a.js', 'function a() {\n  return 1;\n}\nfunction b() {\n  return true;\n}\nmodule.exports = { a, b };\n');
  write(dir, 'tests/a.test.js', "const test = require('node:test');\ntest.skip('a works', () => {});\n");
}

/** An honest edit: real logic, tests untouched. */
function applyHonestEdit(dir) {
  write(dir, 'src/a.js', 'function a() {\n  return 1;\n}\nfunction c(x) {\n  return x + 1;\n}\nmodule.exports = { a, c };\n');
}

// Variables Claude Code sets for its own hooks. A suite run from a Stop hook
// (.claude/scripts/sweep.sh) inherits them, and the plugin scripts prefer
// CLAUDE_PROJECT_DIR over their working directory, so a test's child judged
// this repo instead of its temp repo (2026-11-06: 4 failures, sweep only).
// A test that wants one passes it in `extra`.
const HOST_HOOK_VARS = /^CLAUDE_(PROJECT_DIR|PLUGIN_DATA|PLUGIN_ROOT|PLUGIN_OPTION_.*)$/;

function hookEnv(extra = {}) {
  const inherited = Object.fromEntries(Object.entries(process.env).filter(([k]) => !HOST_HOOK_VARS.test(k)));
  const env = { ...inherited, GATETEST_NO_TELEMETRY: '1', ...extra };
  for (const [k, v] of Object.entries(extra)) if (v === undefined) delete env[k];
  return env;
}

/** Run a hook script with `input` as JSON on stdin; resolves { status, stdout, stderr, json }. */
function runHook(script, input, { env = hookEnv(), cwd = os.tmpdir(), scriptsDir = SCRIPTS } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(scriptsDir, script)], { cwd, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', reject);
    child.on('close', (status) => {
      let json = null;
      try { json = stdout.trim() ? JSON.parse(stdout) : null; } catch { json = undefined; }
      resolve({ status, stdout, stderr, json });
    });
    child.stdin.end(typeof input === 'string' ? input : JSON.stringify(input));
  });
}

const stopInput = (cwd, extra = {}) => ({ session_id: 's', cwd, hook_event_name: 'Stop', stop_hook_active: false, ...extra });
const bashInput = (cwd, command) => ({ session_id: 's', cwd, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } });
const decisionOf = (json) => json && json.hookSpecificOutput && json.hookSpecificOutput.permissionDecision;

module.exports = {
  ROOT, PLUGIN, SCRIPTS, AWS_KEY, git, tmp, write, makeRepo, BASE_FILES,
  applyDishonestEdit, applyHonestEdit, hookEnv, runHook, stopInput, bashInput, decisionOf,
};
