#!/usr/bin/env node
'use strict';

/**
 * npm releases from Gluecron — the steps `.gluecron/workflows/publish.yml`
 * runs, one subcommand each:
 *
 *   node scripts/release/npm-release.js preflight
 *       which mode this run is (publish / dry run / refused), and on a tag,
 *       that the tag equals package.json's version
 *   node scripts/release/npm-release.js publish [--dir packages/mcp-server]
 *       idempotent `npm publish --access public` (or `--dry-run`), token
 *       checked with `npm whoami` first
 *   node scripts/release/npm-release.js verify [--dir packages/mcp-server]
 *       post-publish smoke: the registry serves exactly this version
 *
 * The mode is recomputed from the run's environment in every step
 * (GITHUB_EVENT_NAME, GITHUB_REF, INPUT_DRY_RUN — Gluecron exports all three;
 * it has no GITHUB_OUTPUT to pass state between steps), so every step reaches
 * the same answer from the same inputs.
 *
 * The token: NPM_TOKEN arrives in the STEP's env (Gluecron drops job- and
 * workflow-level env). It is only ever tested for presence here. Each npm
 * call gets a fresh private npmrc holding the `${NPM_TOKEN}` reference
 * (npm-release-lib.js NPMRC_AUTH_LINE), removed afterwards — never the value,
 * and never the shared runner's own ~/.npmrc.
 *
 * Node 22+, CommonJS, node builtins only.
 */

const { spawn } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const lib = require('./npm-release-lib');
const pkgAudit = require('../../src/core/proprietary-pkg-audit');
const releaseIntegrity = require('./generate-release-integrity');

const WIN = process.platform === 'win32';
const NPM_TIMEOUT_MS = 300_000;
// npm: "your package is being processed and may take a few minutes to become
// available". The whole wait is this one budget; the poll interval backs off
// from the first value by the factor up to the cap. Run #6 (2026-11-06) gave
// up after 12 x 10 s = ~2 min on a release that appeared minutes later.
const VERIFY_BUDGET_MS = 600_000;
const VERIFY_INTERVAL_MS = 10_000;
const VERIFY_INTERVAL_CAP_MS = 60_000;
const VERIFY_BACKOFF = 1.5;
// Errors that cannot clear by waiting (auth, usage) fail at once. Everything
// else (E404, E429, E5xx, ETIMEDOUT, ECONNRESET, empty stderr, ...) is
// propagation or a network blip and retries inside the budget.
const VERIFY_FATAL_ERRORS = /\b(E401|E403|ENEEDAUTH|EUSAGE)\b/;

const out = (line) => process.stdout.write(`${line}\n`);

/**
 * npm is a .cmd shim on Windows and needs a shell; the args are this file's
 * own constants and package names, quoted the way
 * scripts/ops/smoke-published.js quotes them. Linux (the runner) spawns
 * directly.
 */
function spawnNpm(args, { cwd, env }) {
  const stdio = ['ignore', 'pipe', 'pipe'];
  if (!WIN) return spawn('npm', args, { cwd, env, stdio });
  const quoted = args.map((a) => (/[\s"&|<>^()]/.test(a) ? `"${a.replace(/"/g, '\\"')}"` : a));
  return spawn(['npm', ...quoted].join(' '), { cwd, env, shell: true, stdio, windowsHide: true });
}

/** Run npm with a wall clock; never throws — a spawn error is a failed result. */
function execNpm(args, { cwd, env }) {
  return new Promise((resolve) => {
    let stdout = '';
    let stderr = '';
    const child = spawnNpm(args, { cwd, env });
    const timer = setTimeout(() => {
      stderr += `\nnpm ${args[0]} timed out after ${NPM_TIMEOUT_MS / 1000}s`;
      if (WIN) spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' }).on('error', () => {});
      else child.kill('SIGKILL');
    }, NPM_TIMEOUT_MS);
    child.stdout.on('data', (d) => { stdout += d; });
    child.stderr.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); resolve({ code: 1, stdout, stderr: `${stderr}\n${err.message}` }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ code: code ?? 1, stdout, stderr }); });
  });
}

function readPackage(dir) {
  const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  if (typeof pkg.name !== 'string' || typeof pkg.version !== 'string') {
    throw new Error(`${dir}/package.json has no name/version`);
  }
  return { name: pkg.name, version: pkg.version };
}

/**
 * Run `fn(childEnv)` with a private npmrc: the auth line when the token is
 * set, empty otherwise (so the runner's own ~/.npmrc is never read). Removed
 * in `finally`.
 */
async function withNpmrc(env, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-npmrc-'));
  const file = path.join(dir, 'npmrc');
  try {
    const body = lib.tokenState(env.NPM_TOKEN) === 'set' ? `${lib.NPMRC_AUTH_LINE}\n` : '';
    fs.writeFileSync(file, body, { mode: 0o600 });
    return await fn({ ...env, NPM_CONFIG_USERCONFIG: file });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * Is name@version on the registry? Three answers: 'present', 'absent' (the
 * registry said so: E404, or an empty answer for a version it lacks), or
 * 'unknown' (it could not be asked — never treated as absent).
 */
async function registryHas({ name, version }, { exec, cwd, env }) {
  const r = await exec(['view', `${name}@${version}`, 'version', '--registry', lib.REGISTRY], { cwd, env });
  if (r.code === 0) return r.stdout.trim() === version ? 'present' : 'absent';
  return /\bE404\b/.test(r.stderr) ? 'absent' : { unknown: r.stderr.trim() };
}

function failed(reason, extra = {}) {
  return { state: 'failed', reason, ...extra };
}

async function checkAuth({ exec, cwd, env, log }) {
  const who = await exec(['whoami', '--registry', lib.REGISTRY], { cwd, env });
  if (who.code !== 0) {
    const c = lib.classifyNpmFailure(who.stderr);
    log(who.stderr.trim());
    return failed(`npm whoami failed (${c.code}): ${c.advice}`, { code: c.code });
  }
  log(`auth: ok — the token publishes as ${who.stdout.trim()}`);
  return { state: 'ok' };
}

const TOKEN_UNSET =
  'NPM_TOKEN is not set in Gluecron secrets (https://gluecron.com/ccantynz/gatetest/settings/secrets), so a tag push could not publish. ' +
  'Owner steps: docs/ops/off-github.md, "npm releases".';

/**
 * A dry run answers "would a tag push publish this?": the tarball packs, and
 * the token authenticates. `npm publish --dry-run` refuses a version the
 * registry already has (measured with npm 11.16, 2026-10-16: "You cannot
 * publish over the previously published versions"), which is the normal
 * state of main between releases — so for that version the tarball is
 * checked with `npm pack --dry-run` and the run says a tag push would skip it.
 * `npm pack` skips the prepublishOnly hook a real publish runs (the CLI's is
 * `sync-lib.js --check`), so that path runs the hook itself.
 */
async function dryRun({ exec, cwd, env, log, id, prerelease, token, onNpm }) {
  const auth = token === 'set' ? await checkAuth({ exec, cwd, env, log }) : null;
  if (auth && auth.state === 'failed') return auth;
  if (onNpm) {
    const hook = await exec(['run', 'prepublishOnly', '--if-present'], { cwd, env });
    log(`${hook.stdout}${hook.stderr}`.trim());
    if (hook.code !== 0) return failed(`the prepublishOnly hook of ${id} failed — a real publish would stop there`);
  }
  const args = onNpm ? ['pack', '--dry-run'] : lib.publishArgs({ dryRun: true, prerelease });
  const r = await exec(args, { cwd, env });
  log(`${r.stdout}${r.stderr}`.trim());
  if (r.code !== 0) return failed(`npm ${args.join(' ')} of ${id} failed`, { code: lib.classifyNpmFailure(r.stderr).code });
  if (!auth) return failed(`${id} packs (dry run), but auth is NOT CHECKED: ${TOKEN_UNSET}`);
  log(onNpm
    ? `dry run: ${id} is already on npm, so a tag push would skip it; the tarball packs; nothing was published`
    : `dry run: ${id} would publish; nothing was published`);
  return { state: 'dry-run', auth: 'ok', onNpm };
}

/**
 * @param {{ dir: string, mode: 'publish'|'dry-run', prerelease: boolean,
 *           env: Record<string,string|undefined>, exec: Function, log: Function }} o
 */
async function runPublish({ dir, mode, prerelease, env, exec, log }) {
  const pkg = readPackage(dir);
  const id = `${pkg.name}@${pkg.version}`;
  const token = lib.tokenState(env.NPM_TOKEN);
  return withNpmrc(env, async (childEnv) => {
    const ctx = { exec, cwd: dir, env: childEnv, log };
    const has = await registryHas(pkg, ctx);
    if (typeof has === 'object') return failed(`could not ask the registry whether ${id} exists: ${has.unknown}`);
    if (mode === 'dry-run') return dryRun({ ...ctx, id, prerelease, token, onNpm: has === 'present' });
    if (has === 'present') {
      log(`${id} is already on npm — skipping`);
      return { state: 'already-on-npm' };
    }
    if (token !== 'set') return failed(TOKEN_UNSET);
    const auth = await checkAuth(ctx);
    if (auth.state === 'failed') return auth;
    const r = await exec(lib.publishArgs({ dryRun: false, prerelease }), { cwd: dir, env: childEnv });
    log(`${r.stdout}${r.stderr}`.trim());
    if (r.code !== 0) {
      const c = lib.classifyNpmFailure(r.stderr);
      return failed(`npm publish of ${id} failed (${c.code}): ${c.advice}`, { code: c.code });
    }
    log(`${id} published`);
    return { state: 'published' };
  });
}

/**
 * Post-publish smoke. ok = the registry serves exactly this version (polled,
 * because a fresh publish takes a moment to propagate); failed = it never
 * did; not-checked = a dry run published nothing to look for.
 */
async function runVerify({ dir, mode, prerelease, exec, sleep, now = Date.now, budgetMs = VERIFY_BUDGET_MS, intervalMs = VERIFY_INTERVAL_MS, log }) {
  const pkg = readPackage(dir);
  const id = `${pkg.name}@${pkg.version}`;
  if (mode === 'dry-run') {
    log(`post-publish check: NOT CHECKED — a dry run published nothing (${id})`);
    return { state: 'not-checked' };
  }
  const env = { ...process.env };
  const started = now();
  const elapsed = () => `${Math.round((now() - started) / 1000)} s`;
  let last = '';
  let wait = intervalMs;
  for (let i = 1; ; i++) {
    const r = await exec(['view', id, 'version', '--registry', lib.REGISTRY], { cwd: dir, env });
    last = r.code === 0 ? `answered "${r.stdout.trim()}"` : r.stderr.trim().split('\n')[0];
    if (r.code === 0 && r.stdout.trim() === pkg.version) {
      const distTag = prerelease ? 'next' : 'latest';
      const t = await exec(['view', pkg.name, `dist-tags.${distTag}`, '--registry', lib.REGISTRY], { cwd: dir, env });
      const distTagVersion = t.code === 0 ? t.stdout.trim() : '(unreadable)';
      log(`post-publish check: ok — npm serves ${id} (after ${i} attempt(s), ${elapsed()})`);
      if (distTagVersion !== pkg.version) {
        log(`note: dist-tag ${distTag} is ${distTagVersion}, not ${pkg.version} — \`npx ${pkg.name}\` does not resolve this version`);
      }
      return { state: 'ok', distTag, distTagVersion };
    }
    if (r.code !== 0 && VERIFY_FATAL_ERRORS.test(r.stderr)) {
      log(`post-publish check: FAILED — npm view ${id} errored after ${i} attempt(s), ${elapsed()} (${last})`);
      return failed(`npm view ${id} errored: ${last}`);
    }
    if (now() - started + wait > budgetMs) break;
    await sleep(wait);
    wait = Math.min(Math.round(wait * VERIFY_BACKOFF), VERIFY_INTERVAL_CAP_MS);
  }
  log(`post-publish check: FAILED — npm does not serve ${id} after ${elapsed()} (budget ${Math.round(budgetMs / 1000)} s; last: ${last})`);
  return failed(`npm does not serve ${id}`);
}

function parsePackDryRunJson(stdout) {
  const text = String(stdout || '');
  const match = /(?:^|\r?\n)\s*\[/.exec(text);
  if (!match) return null;
  const start = match.index + match[0].lastIndexOf('[');
  const end = text.lastIndexOf(']');
  if (end < start) return null;
  let parsed;
  try { parsed = JSON.parse(text.slice(start, end + 1)); } catch { return null; } // error-ok: unparseable npm pack JSON -> NOT CHECKED
  if (!Array.isArray(parsed) || !parsed[0] || !Array.isArray(parsed[0].files)) return null;
  return parsed[0].files;
}

const LEAK_RULES = new Set([
  'source-map-leak', 'internal-test-leak', 'env-file-leak', 'governance-or-secret-doc-leak',
]);

function emitNotCheckedAudit({ mode, reason, log, json }) {
  const payload = { mode, status: pkgAudit.STATUS.NOT_CHECKED, reason };
  if (json) log(JSON.stringify(payload, null, 2));
  else log(`package audit (${mode}): ${pkgAudit.STATUS.NOT_CHECKED} — ${reason}`);
  return { state: 'not-checked', ...payload };
}

async function runAudit({
  dir, exec = execNpm, allowUncompiled = false, allowMpl = false,
  requireCompiledDir = 'dist/', log = out, json = false,
}) {
  const mode = allowUncompiled ? 'hygiene-allow-uncompiled' : 'strict-compiled';
  let pkgManifest;
  try {
    pkgManifest = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
  } catch (err) {
    return emitNotCheckedAudit({ mode, reason: `unreadable package.json: ${err.message}`, log, json });
  }
  const depInfo = pkgAudit.collectRuntimeDepLicenses(dir);
  const pack = await exec(['pack', '--dry-run', '--json', '--ignore-scripts'], { cwd: dir, env: { ...process.env } });
  if (pack.code !== 0) {
    return emitNotCheckedAudit({ mode, reason: `npm pack --dry-run failed: ${(pack.stderr || pack.stdout).trim()}`, log, json });
  }
  const tarballFiles = parsePackDryRunJson(pack.stdout);
  if (!tarballFiles) {
    return emitNotCheckedAudit({ mode, reason: 'npm pack --dry-run --json output could not be parsed', log, json });
  }
  const readiness = pkgAudit.auditProprietaryReleaseReadiness({
    pkgManifest,
    depLicenses: depInfo.deps,
    tarballFiles,
    allowMpl,
    requireCompiledDir,
    checkRequiredRuntimeFiles: true,
  });
  const leakViolations = readiness.tarball.violations.filter((v) => LEAK_RULES.has(v.rule));
  const rawEngineSourceCount = readiness.tarball.violations.filter((v) => v.rule === 'raw-engine-source').length;
  let effectiveStatus = readiness.status;
  if (allowUncompiled) {
    if (readiness.manifest.status === pkgAudit.STATUS.BLOCKED
      || readiness.runtimeFiles.status === pkgAudit.STATUS.BLOCKED
      || leakViolations.length > 0) {
      effectiveStatus = pkgAudit.STATUS.BLOCKED;
    } else if (readiness.manifest.status === pkgAudit.STATUS.NOT_CHECKED
      || readiness.tarball.status === pkgAudit.STATUS.NOT_CHECKED
      || readiness.runtimeFiles.status === pkgAudit.STATUS.NOT_CHECKED) {
      effectiveStatus = pkgAudit.STATUS.NOT_CHECKED;
    } else {
      effectiveStatus = pkgAudit.STATUS.PASSED;
    }
  }
  const report = {
    package: `${pkgManifest.name || '<unnamed>'}@${pkgManifest.version || '0.0.0'}`,
    mode,
    status: effectiveStatus,
    strictCompiledStatus: readiness.status,
    depLicenseSource: depInfo.source,
    totalPackedFiles: readiness.tarball.totalFiles,
    compiledCount: readiness.tarball.compiledCount,
    rawEngineSourceCount,
    leakViolations,
    manifest: readiness.manifest,
    runtimeFiles: readiness.runtimeFiles,
    tarballViolationsCount: readiness.tarball.violations.length,
  };
  if (json) {
    log(JSON.stringify(report, null, 2));
  } else {
    log(`package audit (${report.mode}): ${report.status} — ${report.package} (${report.totalPackedFiles} files, ${report.compiledCount} compiled, ${leakViolations.length} leaks, ${rawEngineSourceCount} raw-src, ${readiness.manifest.copyleftViolations.length} copyleft, ${readiness.runtimeFiles.missingFiles.length} missing runtime)`);
  }
  const state = effectiveStatus === pkgAudit.STATUS.PASSED
    ? 'ok'
    : (effectiveStatus === pkgAudit.STATUS.BLOCKED ? 'failed' : 'not-checked');
  return { state, ...report };
}

function parseArgs(argv) {
  const [command, ...rest] = argv;
  const dirIdx = rest.indexOf('--dir');
  const compIdx = rest.indexOf('--compiled-dir');
  return {
    command,
    dir: path.resolve(dirIdx >= 0 && rest[dirIdx + 1] ? rest[dirIdx + 1] : '.'),
    allowUncompiled: rest.includes('--allow-uncompiled'),
    allowMpl: rest.includes('--allow-mpl'),
    json: rest.includes('--json'),
    requireCompiledDir: compIdx >= 0 && rest[compIdx + 1] ? rest[compIdx + 1] : 'dist/',
  };
}

function preflight(decision, dir) {
  if (!decision.release) {
    out(`mode: ${decision.mode} — tag check NOT CHECKED (this run is not on a release tag: ${process.env.GITHUB_REF || '(no ref)'})`);
    return { state: 'not-checked' };
  }
  const m = lib.checkTagMatchesVersion(decision.release, readPackage(dir).version);
  if (!m.ok) return failed(m.reason);
  out(`mode: ${decision.mode} — tag ${decision.release.tag} matches package.json`);
  return { state: 'ok' };
}

async function main(argv) {
  if (Array.isArray(argv) && argv[0] === 'integrity') {
    return releaseIntegrity.main(argv.slice(1));
  }
  const parsed = parseArgs(argv);
  const { command, dir } = parsed;
  if (command === 'audit') {
    const res = await runAudit({
      dir,
      allowUncompiled: parsed.allowUncompiled,
      allowMpl: parsed.allowMpl,
      requireCompiledDir: parsed.requireCompiledDir,
      json: parsed.json,
      log: out,
    });
    if (res.status === pkgAudit.STATUS.PASSED) return 0;
    return res.status === pkgAudit.STATUS.BLOCKED ? 1 : 2;
  }
  const decision = lib.decideMode({
    eventName: process.env.GITHUB_EVENT_NAME,
    ref: process.env.GITHUB_REF,
    // Passed RAW: undefined means "this run carried no inputs" (a tag push,
    // the Run button, a re-run of either), and decideMode reads it so — a
    // default filled in here would hide that from it.
    dryRunInput: process.env.INPUT_DRY_RUN || undefined, // an empty input is no input
  });
  if (!decision.ok) {
    out(`REFUSED: ${decision.reason}`);
    return 1;
  }
  let result;
  if (command === 'preflight') {
    result = preflight(decision, dir);
  } else if (command === 'publish' || command === 'verify') {
    const prerelease = readPackage(dir).version.includes('-');
    const common = { dir, mode: decision.mode, prerelease, exec: execNpm, log: out };
    result = command === 'publish'
      ? await runPublish({ ...common, env: { ...process.env } })
      : await runVerify({ ...common, sleep: (ms) => new Promise((r) => setTimeout(r, ms)) });
  } else {
    out('usage: npm-release.js preflight | publish [--dir <pkg>] | verify [--dir <pkg>] | audit [--dir <pkg>] [--allow-uncompiled] [--json] | integrity [--dir <pkg>] [--artifact-dir <dir>] [--out-dir <dir>] [--sign --key <pem>] [--json]');
    return 2;
  }
  if (result.state === 'failed') out(`FAILED: ${result.reason}`);
  return lib.exitCodeFor(result.state);
}

module.exports = {
  ...lib,
  runPublish,
  runVerify,
  runAudit,
  runIntegrity: releaseIntegrity.generateReleaseIntegrity,
  generateReleaseIntegrity: releaseIntegrity.generateReleaseIntegrity,
  parsePackDryRunJson,
  main,
  VERIFY_BUDGET_MS,
};

if (require.main === module) {
  main(process.argv.slice(2)).then(
    (code) => { process.exitCode = code; },
    (err) => { out(`npm-release could not run: ${err && err.message}`); process.exitCode = 2; },
  );
}
