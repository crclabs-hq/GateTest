/**
 * Install-script heuristics over packages ALREADY on disk in node_modules.
 * Nothing is installed or executed; we read package.json "scripts" and, for a
 * `node <file>` hook, that one file (<= 256 KB). A package that declares
 * preinstall / install / postinstall is flagged only when the hook (or the file
 * it runs) shows a malware shape:
 *   - network fetch piped to a shell (curl | sh, wget -qO- | bash, iwr | iex)
 *   - eval / new Function / vm of a decoded base64 blob
 *   - a large base64 blob (>= 200 chars) in the hook
 *   - a network client together with a credential read (.npmrc, NPM_TOKEN, ...)
 * Benign hooks (node-gyp rebuild, node-gyp-build, prebuild-install, husky,
 * patch-package, tsc) match none of these. Known binary downloaders are listed
 * in BINARY_DOWNLOADERS and are not judged on "network" alone.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parseJsonText } = require('../json-text');
const { HOOKS: PERSISTENCE_HOOKS, analyzePackagePersistence } = require('../supply-chain-persistence');

const HOOKS = ['preinstall', 'install', 'postinstall'];
const MAX_PACKAGES = 5000;
const MAX_FILE = 256 * 1024;

const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:ba|z|da|k)?sh\b|\b(?:iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i;
const FETCH_AND_RUN = /\b(?:curl|wget)\b[^\n]*(?:&&|;)\s*(?:chmod\s+\+x|sh|bash|\.\/)/i;
const EVAL_DECODED = /\b(?:eval|new\s+Function|vm\.runIn\w+)\s*\([^)]*(?:atob|base64|fromCharCode)|(?:atob|Buffer\.from)\s*\([^)]*(?:base64)[^)]*\)\s*[^;\n]*\b(?:eval|Function)\b|base64\s+(?:-d|--decode)[^\n]*\|\s*(?:ba)?sh\b/i;
const BIG_BLOB = /[A-Za-z0-9+/]{200,}={0,2}/;
const NET_CLIENT = /\b(?:require\(\s*['"](?:node:)?https?['"]\s*\)|fetch\(|XMLHttpRequest|\bcurl\b|\bwget\b|net\.connect|dns\.resolve)/;
const CREDENTIAL_READ = /(?:\.npmrc|NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|AWS_SECRET_ACCESS_KEY|\.ssh\/id_|\.aws\/credentials)/;

const BINARY_DOWNLOADERS = new Set([
  'esbuild', 'puppeteer', 'puppeteer-core', 'electron', 'sharp', 'playwright', 'playwright-core', 'cypress',
  '@swc/core', 'node-sass', 'sqlite3', 'canvas', 'fsevents', 'better-sqlite3', 're2', 'protobufjs',
  'core-js', 'core-js-pure', 'nodemon', 'ejs', 'husky', 'msw', 'dd-trace', 'lefthook', 'sentry-cli',
  '@sentry/cli', 'chromedriver', 'geckodriver', 'phantomjs-prebuilt', 'grpc', '@prisma/engines', 'prisma',
]);

function judgeText(text, { allowNetwork }) {
  const reasons = [];
  if (PIPE_TO_SHELL.test(text)) reasons.push('downloads and pipes straight into a shell');
  else if (FETCH_AND_RUN.test(text)) reasons.push('downloads a file and runs it');
  if (EVAL_DECODED.test(text)) reasons.push('evaluates a base64-decoded payload');
  if (BIG_BLOB.test(text)) reasons.push('contains a large base64-looking blob');
  if (!allowNetwork && NET_CLIENT.test(text) && CREDENTIAL_READ.test(text)) reasons.push('reads credentials and has a network client');
  return reasons;
}

function readSmall(file) {
  try {
    const st = fs.statSync(file);
    return st.isFile() && st.size <= MAX_FILE ? fs.readFileSync(file, 'utf-8') : null;
  } catch { return null; }
}

function referencedFile(pkgDir, cmd) {
  const m = /^\s*node\s+(?:--[\w-]+\s+)*['"]?(\.?\/?[\w@./-]+\.(?:c|m)?js)['"]?\s*$/.exec(cmd);
  if (!m) return null;
  try {
    // realpath both sides: a symlinked hook target outside the package is never read.
    const real = fs.realpathSync(path.resolve(pkgDir, m[1]));
    const base = fs.realpathSync(pkgDir);
    return real.startsWith(base + path.sep) ? real : null;
  } catch { return null; }
}

function inspectPackage(pkgDir, pkg, unparsedOut = null) {
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const allowNetwork = BINARY_DOWNLOADERS.has(pkg.name);
  const byHook = new Map();
  const recordHook = (hook, reasons, persistenceCodes = []) => {
    const cmd = typeof scripts[hook] === 'string' ? scripts[hook] : '';
    const existing = byHook.get(hook);
    if (existing) {
      existing.reasons = [...new Set([...existing.reasons, ...reasons])];
      if (persistenceCodes.length) {
        existing.persistenceCodes = [...new Set([...(existing.persistenceCodes || []), ...persistenceCodes])];
      }
      return;
    }
    const entry = { hook, command: cmd.slice(0, 200), reasons: [...new Set(reasons)] };
    if (persistenceCodes.length) entry.persistenceCodes = [...new Set(persistenceCodes)];
    byHook.set(hook, entry);
  };
  for (const hook of HOOKS) {
    const cmd = scripts[hook];
    if (typeof cmd !== 'string') continue;
    let reasons = judgeText(cmd, { allowNetwork });
    const file = referencedFile(pkgDir, cmd);
    const body = file ? readSmall(file) : null;
    if (body) reasons = reasons.concat(judgeText(body, { allowNetwork }).map((r) => `${r} (in ${path.relative(fs.realpathSync(pkgDir), file)})`));
    if (reasons.length) recordHook(hook, reasons);
  }
  if (PERSISTENCE_HOOKS.some((h) => typeof scripts[h] === 'string') && fs.existsSync(path.join(pkgDir, 'package.json'))) {
    const persistence = analyzePackagePersistence(pkgDir);
    for (const pf of persistence.findings) {
      const reason = pf.file && pf.file !== 'package.json' ? `${pf.message} (in ${pf.file})` : pf.message;
      recordHook(pf.hook, [reason], [pf.code]);
    }
    if (Array.isArray(unparsedOut)) {
      for (const u of persistence.unparsedFiles) unparsedOut.push(u);
    }
  }
  return [...byHook.values()];
}

function packageDirs(nodeModules, found, depth) {
  let entries;
  try { entries = fs.readdirSync(nodeModules, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    if (found.length >= MAX_PACKAGES) return;
    if (!e.isDirectory() || e.name === '.bin' || e.name === '.cache') continue;
    const dir = path.join(nodeModules, e.name);
    if (e.name === '.pnpm') {
      for (const v of safeDirs(dir)) packageDirs(path.join(dir, v, 'node_modules'), found, depth);
    } else if (e.name[0] === '@') {
      for (const s of safeDirs(dir)) addPackage(path.join(dir, s), found, depth);
    } else if (e.name[0] !== '.') {
      addPackage(dir, found, depth);
    }
  }
}

function safeDirs(dir) {
  try { return fs.readdirSync(dir, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name); } catch { return []; }
}

function addPackage(dir, found, depth) {
  found.push(dir);
  if (depth < 4) packageDirs(path.join(dir, 'node_modules'), found, depth + 1);
}

/**
 * @returns {{checked: number, findings: object[]}|{notChecked: string}}
 */
function scanInstallScripts(projectRoot) {
  const nm = path.join(projectRoot, 'node_modules');
  if (!fs.existsSync(nm)) return { notChecked: 'no installed packages' };
  const dirs = [];
  packageDirs(nm, dirs, 0);
  if (dirs.length === 0) return { notChecked: 'no installed packages' };
  const findings = [];
  const unparsed = [];
  for (const dir of dirs) {
    const relDir = path.relative(projectRoot, dir);
    const raw = readSmall(path.join(dir, 'package.json'));
    if (!raw) continue;
    let pkg;
    try { pkg = parseJsonText(raw); } catch (err) {
      unparsed.push({ name: path.basename(dir), dir: relDir, file: 'package.json', reason: err && err.message ? err.message : 'invalid JSON' });
      continue;
    }
    const pkgUnparsed = [];
    for (const f of inspectPackage(dir, pkg, pkgUnparsed)) {
      findings.push({ name: pkg.name || path.basename(dir), version: pkg.version || '?', dir: relDir, ...f });
    }
    for (const u of pkgUnparsed) {
      unparsed.push({ name: pkg.name || path.basename(dir), dir: relDir, ...u });
    }
  }
  return { checked: dirs.length, findings, unparsed };
}

module.exports = { scanInstallScripts, inspectPackage, judgeText };
