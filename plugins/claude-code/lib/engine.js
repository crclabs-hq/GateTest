'use strict';
/**
 * Find and drive the GateTest engine (@gatetest/cli). The plugin ships no
 * copy of any rule: the stub / skipped-test rules are the engine's own
 * fake-fix detector, the secret rules are its secrets module, the base a
 * branch is judged against is its diff-base. Doctrine #4: one definition.
 *
 * Where the engine is, in order:
 *   1. GATETEST_ENGINE_ROOT
 *   2. the checkout or npm package this plugin directory sits in (../..)
 *   3. node_modules/@gatetest/cli of the project being worked on
 *   4. ${CLAUDE_PLUGIN_DATA}/engine/node_modules/@gatetest/cli, which
 *      session-start.js installs when nothing above exists
 * Not found, or an engine too old to have a piece, is "not checked" and says
 * which piece. It is never a pass.
 */
const { spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');

const PACKAGE = '@gatetest/cli';
const PLUGIN_ROOT = path.resolve(__dirname, '..');

function resolveCliEntry(dir) {
  const compiled = path.join(dir, 'dist', 'gatetest.js');
  if (fs.existsSync(compiled)) return compiled;
  const source = path.join(dir, 'bin', 'gatetest.js');
  if (fs.existsSync(source)) return source;
  return null;
}

function isEngineRoot(dir) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    return pkg.name === PACKAGE && resolveCliEntry(dir) !== null;
  } catch { return false; } // error-ok — a directory without a readable package.json is not an engine
}

/** @returns {{ root: string, source: string }|null} */
function locate({ env = process.env, cwd = process.cwd(), pluginRoot = PLUGIN_ROOT } = {}) {
  const candidates = [
    ['GATETEST_ENGINE_ROOT', env.GATETEST_ENGINE_ROOT],
    ['plugin checkout', path.resolve(pluginRoot, '..', '..')],
    ['project node_modules', path.join(cwd, 'node_modules', '@gatetest', 'cli')],
    ['plugin data', env.CLAUDE_PLUGIN_DATA && path.join(env.CLAUDE_PLUGIN_DATA, 'engine', 'node_modules', '@gatetest', 'cli')],
  ];
  for (const [source, dir] of candidates) {
    if (dir && isEngineRoot(dir)) return { root: dir, source };
  }
  return null;
}

/**
 * The engine pieces the hooks call, and which are missing from this version.
 * @returns {{ judgeDiffPatterns: Function|null, resolveDiffBase: Function|null, missing: string[] }}
 */
function load(root) {
  const missing = [];
  let compiledLoader = null;
  try {
    const distIndexPath = path.join(root, 'dist', 'index.js');
    if (fs.existsSync(distIndexPath)) {
      const distIndex = require(distIndexPath);
      if (distIndex && typeof distIndex.loadInternalModule === 'function') {
        compiledLoader = distIndex.loadInternalModule;
      }
    }
  } catch { /* fall through to source checkout */ } // error-ok — fallback and missing[] handle unreadable dist/index.js
  const tryLoad = (rel, name) => {
    if (compiledLoader) {
      try {
        const mod = compiledLoader(rel);
        if (mod && typeof mod[name] === 'function') return mod[name];
      } catch { /* fall through to source checkout */ } // error-ok — missing piece falls back or is reported below
    }
    try {
      const mod = require(path.join(root, rel));
      if (mod && typeof mod[name] === 'function') return mod[name];
    } catch { /* fall through to missing */ } // error-ok — a missing piece is reported below, not swallowed
    missing.push(name);
    return null;
  };
  return {
    judgeDiffPatterns: tryLoad('src/modules/fake-fix-detector.js', 'judgeDiffPatterns'),
    resolveDiffBase: tryLoad('src/core/diff-base.js', 'resolveDiffBase'),
    missing,
  };
}

/** How long one quick-suite run may take. GATETEST_SUITE_TIMEOUT_MS shortens it (tests, slow machines). */
function suiteTimeoutMs(env = process.env, fallback = 40000) {
  const n = Number(env.GATETEST_SUITE_TIMEOUT_MS);
  return Number.isFinite(n) && n >= 100 ? n : fallback;
}

const lineOf = (n) => (Number.isInteger(n) && n > 0 ? n : null);

/**
 * The engine's quick suite over exactly these files. Blocking findings only,
 * and only in these files.
 * @returns {{ status: 'ok', blocking: Array, total: number }
 *         (`skipped`: files the engine cannot be asked about - a backslash in the name)
 *         | { status: 'timeout' } | { status: 'failed', detail: string }}
 */
function runQuickSuite({ root, projectRoot, files, timeoutMs, env = process.env }) {
  if (!files.length) return { status: 'ok', blocking: [], total: 0 };
  const cliEntry = resolveCliEntry(root);
  if (!cliEntry) return { status: 'failed', detail: 'engine CLI entry not found (expected dist/gatetest.js or bin/gatetest.js)' };
  const args = [cliEntry, '--suite', 'quick', '--project', projectRoot,
    ...files.flatMap((f) => ['--file', f]), '--format', 'json', '--no-artifacts'];
  const r = spawnSync(process.execPath, args, {
    cwd: projectRoot, env, encoding: 'utf8', timeout: timeoutMs, killSignal: 'SIGKILL',
    maxBuffer: 64 * 1024 * 1024, windowsHide: true,
  });
  if (r.error && r.error.code === 'ETIMEDOUT') return { status: 'timeout' };
  if (r.error) return { status: 'failed', detail: r.error.message.slice(0, 120) };
  const start = (r.stdout || '').indexOf('{');
  let report;
  try { report = JSON.parse(r.stdout.slice(start)); } catch {
    return { status: 'failed', detail: `no report (exit ${r.status}): ${String(r.stderr || '').trim().split('\n').pop().slice(0, 120)}` };
  }
  const inSet = new Set(files);
  const blocking = (report.issues || [])
    .filter((i) => i.blocking && i.file && inSet.has(String(i.file).replace(/\\/g, '/')))
    .map((i) => ({ module: i.module, ruleId: i.ruleId, file: String(i.file).replace(/\\/g, '/').replace(/[\r\n]/g, '\u2424'), line: lineOf(i.line), message: i.message }));
  // The engine reads every path with `\` as a separator, so a file whose NAME
  // holds a backslash (legal on POSIX) is read as a different path and never
  // scanned. Say so: callers print these under "not checked".
  const skipped = files.filter((f) => f.includes('\\'));
  return { status: 'ok', blocking, total: files.length, skipped };
}

/**
 * What session-start.js runs when no engine exists: npm into the plugin's data
 * directory, scripts off. Pure, so a test can read the plan without a network.
 */
function installPlan(env = process.env) {
  if (!env.CLAUDE_PLUGIN_DATA) return null;
  const dir = path.join(env.CLAUDE_PLUGIN_DATA, 'engine');
  return { dir, command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    args: ['install', '--prefix', dir, PACKAGE, '--ignore-scripts', '--no-audit', '--no-fund', '--loglevel=error'] };
}

module.exports = { locate, load, runQuickSuite, installPlan, isEngineRoot, resolveCliEntry, suiteTimeoutMs, PACKAGE };
