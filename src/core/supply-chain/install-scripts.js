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

const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const { parseJsonText } = require('../json-text');
const { HOOKS: PERSISTENCE_HOOKS, analyzePackagePersistence } = require('../supply-chain-persistence');
const {
  STAGE0_SCORER_VERSION,
  analyzePackageArtifactStage0,
  createDetonationCache,
} = require('../supply-chain-detonation-stage0');

const HOOKS = ['preinstall', 'install', 'postinstall'];
const STAGE0_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const MAX_PACKAGES = 5000;
const MAX_FILE = 256 * 1024;
const NODE_REF_RE = /(?:^|&&|\|\||;)\s*node\s+(?:--[\w=-]+\s+)*['"]?(\.?\/?[\w@./-]+\.(?:c|m)?js)['"]?(?=\s|$|&&|\|\||;)/g;

const PIPE_TO_SHELL = /\b(?:curl|wget)\b[^\n|;]*\|\s*(?:sudo\s+)?(?:(?:\/[\w.-]+)+\/|env\s+)?(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b|\b(?:iwr|Invoke-WebRequest|irm|Invoke-RestMethod)\b[^\n|]*\|\s*(?:iex|Invoke-Expression)\b/i;
const FETCH_AND_RUN = /\b(?:curl|wget)\b[^\n]*(?:&&|;)\s*(?:chmod\s+(?:[augo]*\+x|[0-7]*[1357][0-7]*)|(?:(?:\/[\w.-]+)+\/)?(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b|\.\/)/i;
const EVAL_DECODED = /\b(?:eval|new\s+Function|vm\.runIn\w+|exec(?:Sync)?|spawn(?:Sync)?)\s*\([^)]*(?:atob|base64|fromCharCode)|(?:atob|Buffer\.from)\s*\([^)]*(?:base64|hex)[^)]*\)\s*[^;\n]*\b(?:eval|Function|exec(?:Sync)?)\b|base64\s+(?:-d|--decode)[^\n]*\|\s*(?:sudo\s+)?(?:(?:\/[\w.-]+)+\/|env\s+)?(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b/i;
const BIG_BLOB = /[A-Za-z0-9+/]{200,}={0,2}/;
const NET_CLIENT = /\b(?:require\(\s*['"](?:node:)?(?:https?|net|dns|axios|got|undici|node-fetch)['"]\s*\)|fetch\(|XMLHttpRequest|\bcurl\b|\bwget\b|net\.connect|dns\.(?:resolve|lookup)|(?:axios|got|undici)\.(?:post|get|put|request)\()/;
const CREDENTIAL_READ = /(?:\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.kube\/config|\.docker\/config\.json|NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|ANTHROPIC_API_KEY|\.ssh\/id_|\.aws\/credentials|\$\(\s*env\s*\)|\bprintenv\b)/;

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

function pathPresent(p) {
  try { fs.lstatSync(p); return true; }
  catch (err) { return Boolean(err && err.code !== 'ENOENT'); }
}

function readContainedRef(pkgDir, ref) {
  const cleanRef = ref.replace(/^\.\//, '');
  const absPkg = path.resolve(pkgDir);
  const candidate = path.resolve(absPkg, cleanRef);
  if (!cleanRef || cleanRef.includes('..') || cleanRef.includes('\\') || path.isAbsolute(cleanRef) || /^[a-zA-Z]:/.test(cleanRef) || !candidate.startsWith(absPkg + path.sep)) {
    return { escaped: true, ref: cleanRef, reason: 'install script path traverses outside package root' };
  }
  try { fs.lstatSync(candidate); } catch (err) {
    if (err && err.code === 'ENOENT') {
      try {
        const base = fs.realpathSync(pkgDir);
        let cur = path.dirname(candidate);
        while (!pathPresent(cur)) { const parent = path.dirname(cur); if (parent === cur) break; cur = parent; }
        const realAnc = fs.realpathSync(cur);
        if (realAnc !== base && !realAnc.startsWith(base + path.sep)) {
          return { escaped: true, ref: cleanRef, reason: 'install script parent symlink resolves outside package root' };
        }
        return { missing: true, ref: cleanRef };
      } catch (ancErr) {
        return { unreadable: true, ref: cleanRef, reason: ancErr && ancErr.message ? ancErr.message : 'unreadable' };
      }
    }
    return { unreadable: true, ref: cleanRef, reason: err && err.message ? err.message : 'unreadable' };
  }
  try {
    const base = fs.realpathSync(pkgDir);
    const real = fs.realpathSync(candidate);
    if (!real.startsWith(base + path.sep)) {
      return { escaped: true, ref: cleanRef, reason: 'install script symlink resolves outside package root' };
    }
    const text = readSmall(real);
    if (text === null) return { unreadable: true, ref: cleanRef, reason: 'install script unreadable or exceeds size limit' };
    return { ref: cleanRef, text };
  } catch (err) {
    return { unreadable: true, ref: cleanRef, reason: err && err.message ? err.message : 'unreadable' };
  }
}

function collectStage0Artifact(pkgDir, pkg, options = {}) {
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const files = {};
  const refToHook = new Map();
  const existingRefs = new Set();
  const absentPrepareRefs = new Set();
  const refErrors = new Map();
  for (const hook of STAGE0_HOOKS) {
    const cmd = scripts[hook];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    NODE_REF_RE.lastIndex = 0;
    for (let m = NODE_REF_RE.exec(cmd); m; m = NODE_REF_RE.exec(cmd)) {
      const loaded = readContainedRef(pkgDir, m[1]);
      if (!refToHook.has(loaded.ref)) refToHook.set(loaded.ref, hook);
      if (loaded.text !== undefined) {
        files[loaded.ref] = loaded.text;
        existingRefs.add(loaded.ref);
      } else if (loaded.missing && hook === 'prepare') {
        absentPrepareRefs.add(loaded.ref);
      } else if (loaded.missing) {
        existingRefs.add(loaded.ref);
        refErrors.set(loaded.ref, 'referenced install script missing on disk');
      } else if (loaded.escaped || loaded.unreadable) {
        existingRefs.add(loaded.ref);
        if (loaded.reason) refErrors.set(loaded.ref, loaded.reason);
      }
    }
  }
  const hash = crypto.createHash('sha256').update(JSON.stringify(scripts));
  for (const k of Object.keys(files).sort()) hash.update(`\0${k}\0${files[k]}`);
  for (const k of [...absentPrepareRefs].sort()) hash.update(`\0absent-prepare:${k}`);
  for (const k of [...refErrors.keys()].sort()) hash.update(`\0err:${k}\0${refErrors.get(k)}`);
  const contentDigest = `sha256-${hash.digest('hex').slice(0, 24)}`;
  const integrity = typeof options.integrity === 'string' && options.integrity.trim()
    ? `${options.integrity.trim()}+${contentDigest}`
    : contentDigest;
  return {
    artifact: {
      ecosystem: 'npm',
      name: pkg.name || path.basename(pkgDir),
      version: pkg.version || '?',
      integrity,
      packageJson: pkg,
      files,
      absentPrepareRefs: [...absentPrepareRefs],
    },
    refToHook,
    existingRefs,
    refErrors,
  };
}

function inspectPackageStage0(pkgDir, pkg, options = {}) {
  const scripts = pkg && pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  if (!STAGE0_HOOKS.some((h) => typeof scripts[h] === 'string' && scripts[h].trim())) return null;
  const { artifact, refToHook, existingRefs, refErrors } = collectStage0Artifact(pkgDir, pkg, options);
  const verdict = analyzePackageArtifactStage0(artifact, { cache: options.cache || null });
  return { verdict, refToHook, existingRefs, refErrors };
}

function loadLockfileIntegrities(projectRoot) {
  const map = new Map();
  const lockRaw = readSmall(path.join(projectRoot, 'package-lock.json'));
  if (!lockRaw) return map;
  let lock;
  try { lock = parseJsonText(lockRaw); } catch (err) { return err ? map : map; }
  const pkgs = lock && lock.packages && typeof lock.packages === 'object' ? lock.packages : null;
  if (!pkgs) return map;
  for (const [rel, meta] of Object.entries(pkgs)) {
    if (rel && meta && typeof meta.integrity === 'string' && meta.integrity.trim()) {
      map.set(rel.replace(/\\/g, '/'), meta.integrity.trim());
    }
  }
  return map;
}

function inspectPackage(pkgDir, pkg, unparsedOut = null, options = {}) {
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const allowNetwork = BINARY_DOWNLOADERS.has(pkg.name);
  const byHook = new Map();
  const recordHook = (hook, reasons, persistenceCodes = [], stage0Info = null) => {
    const cmd = typeof scripts[hook] === 'string' ? scripts[hook] : '';
    const existing = byHook.get(hook);
    if (existing) {
      existing.reasons = [...new Set([...existing.reasons, ...reasons])];
      if (persistenceCodes.length) {
        existing.persistenceCodes = [...new Set([...(existing.persistenceCodes || []), ...persistenceCodes])];
      }
      if (stage0Info) {
        existing.stage0Signals = [...new Set([...(existing.stage0Signals || []), ...stage0Info.signals])];
        existing.stage0Score = Math.max(existing.stage0Score || 0, stage0Info.score || 0);
        existing.stage0Verdict = stage0Info.verdict;
        existing.stage0CacheKey = stage0Info.cacheKey;
      }
      return;
    }
    const entry = { hook, command: cmd.slice(0, 200), reasons: [...new Set(reasons)] };
    if (persistenceCodes.length) entry.persistenceCodes = [...new Set(persistenceCodes)];
    if (stage0Info) {
      entry.stage0Signals = [...new Set(stage0Info.signals)];
      entry.stage0Score = stage0Info.score;
      entry.stage0Verdict = stage0Info.verdict;
      entry.stage0CacheKey = stage0Info.cacheKey;
    }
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
  const stage0 = inspectPackageStage0(pkgDir, pkg, options);
  if (stage0) {
    const { verdict, refToHook, existingRefs, refErrors } = stage0;
    if (verdict.verdict === 'malicious') {
      for (const sig of verdict.signals) {
        const hookMatch = /^package\.json:scripts\.(\w+)$/.exec(sig.source);
        const hook = hookMatch ? hookMatch[1] : (refToHook.get(sig.source) || STAGE0_HOOKS.find((h) => typeof scripts[h] === 'string') || 'install');
        const reason = hookMatch ? sig.detail : `${sig.detail} (in ${sig.source})`;
        recordHook(hook, [reason], [], {
          signals: [sig.id],
          score: verdict.score,
          verdict: verdict.verdict,
          cacheKey: verdict.cacheKey,
        });
      }
    }
    if (Array.isArray(unparsedOut) && Array.isArray(verdict.unparsedFiles) && verdict.unparsedFiles.length > 0) {
      const seenFiles = new Set(unparsedOut.map((u) => u.file));
      for (const uFile of verdict.unparsedFiles) {
        const isInline = uFile.startsWith('package.json:scripts.');
        if ((isInline || existingRefs.has(uFile)) && !seenFiles.has(uFile)) {
          seenFiles.add(uFile);
          unparsedOut.push({ file: uFile, reason: refErrors.get(uFile) || verdict.reason || 'stage0 unparseable install script' });
        }
      }
    }
    if (options.onStage0Result) options.onStage0Result(verdict);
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
function scanInstallScripts(projectRoot, options = {}) {
  const nm = path.join(projectRoot, 'node_modules');
  if (!fs.existsSync(nm)) return { notChecked: 'no installed packages' };
  const dirs = [];
  packageDirs(nm, dirs, 0);
  if (dirs.length === 0) return { notChecked: 'no installed packages' };
  const cache = options && options.cache ? options.cache : createDetonationCache();
  const integrities = loadLockfileIntegrities(projectRoot);
  const findings = [];
  const unparsed = [];
  const stage0 = { scorerVersion: STAGE0_SCORER_VERSION, analyzed: 0, malicious: 0, notChecked: 0 };
  const onStage0Result = (verdict) => {
    stage0.analyzed += 1;
    if (verdict.verdict === 'malicious') stage0.malicious += 1;
    else if (verdict.verdict === 'not_checked') stage0.notChecked += 1;
  };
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
    const integrity = integrities.get(relDir.replace(/\\/g, '/')) || null;
    for (const f of inspectPackage(dir, pkg, pkgUnparsed, { cache, integrity, onStage0Result })) {
      findings.push({ name: pkg.name || path.basename(dir), version: pkg.version || '?', dir: relDir, ...f });
    }
    for (const u of pkgUnparsed) {
      unparsed.push({ name: pkg.name || path.basename(dir), dir: relDir, ...u });
    }
  }
  stage0.cacheStats = typeof cache.stats === 'function' ? cache.stats() : null;
  return { checked: dirs.length, findings, unparsed, stage0 };
}

module.exports = { scanInstallScripts, inspectPackage, inspectPackageStage0, judgeText, createDetonationCache };
