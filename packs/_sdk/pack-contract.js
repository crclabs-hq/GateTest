'use strict';

const fs = require('node:fs');
const path = require('node:path');

const MAX_PACK_LOC = 1500;
const MAX_SOURCE_LINE_LENGTH = 240;
const MIN_STANDING_THRESHOLD = 0.95;

const ALLOWED_CORE_PARSERS = new Set([
  'js-ts', 'php', 'python', 'sql', 'bash', 'go', 'java', 'rust',
  'dockerfile', 'terraform', 'ci-yaml', 'lockfile', 'cyclonedx',
]);
const ALLOWED_REPORT_FORMATS = new Set(['md', 'html', 'json', 'sarif', 'cyclonedx']);
const ALLOWED_DEFAULT_VERDICTS = new Set(['ADVISORY', 'NOT CHECKED', 'BLOCKED']);
const ALLOWED_NODE_BUILTINS = new Set(['path', 'crypto', 'url']);
const BANNED_NODE_BUILTINS = new Set([
  'fs', 'fs/promises', 'child_process', 'worker_threads',
  'http', 'https', 'http2', 'net', 'tls', 'dgram', 'dns', 'cluster',
]);
const BANNED_PACKAGE_PREFIXES = [
  'tree-sitter', 'web-tree-sitter', 'acorn', 'typescript', '@babel/parser',
  'esprima', 'php-parser', 'cloudflare', '@cloudflare/', 'wrangler',
  'datadog', 'dd-trace', '@sentry/', 'posthog', 'mixpanel', '@segment/',
  '@vercel/', '@aws-sdk/', '@google-cloud/', 'fastly', 'akamai',
  'axios', 'got', 'node-fetch', 'undici', 'puppeteer', 'playwright',
];
const ALLOWED_PARENT_IMPORTS = new Set([
  '../_sdk/pack-contract', '../_sdk/pack-contract.js',
  '../../src/core/invariant-sdk', '../../src/core/invariant-sdk.js',
  '../../src/core/report-renderer', '../../src/core/report-renderer.js',
]);
const MANIFEST_DEP_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
const KEBAB_ID_RE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const SEMVER_RE = /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
const SOURCE_EXT_RE = /\.(?:[cm]?js|[cm]?ts|jsx|tsx)$/i;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

const FORBIDDEN_PATTERNS = [
  { name: 'dynamic eval/Function', re: new RegExp('\\b(?:' + 'ev' + 'al|(?:new\\s+)?' + 'Fun' + 'ction)\\s*\\(') },
  { name: 'process.env access', re: /\bprocess\s*(?:\.\s*env\b|\[\s*['"]env['"]\s*\])/ },
  { name: 'direct network egress', re: /\b(?:fetch\s*\(|XMLHttpRequest\b|WebSocket\b)/ },
  { name: 'dynamic RegExp constructor', re: /\bnew\s+RegExp\s*\(/ },
  { name: 'custom lexer loop', re: /\.\s*(?:charCodeAt|codePointAt)\s*\(/ },
];

function readRegularFileSafe(filePath) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file', content: null };
    return { ok: true, reason: null, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { ok: false, reason: 'symlink', content: null };
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { ok: false, reason: 'missing', content: null };
    return { ok: false, reason: err && err.code ? err.code : 'read-error', content: null };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (closeErr) { void closeErr; }
    }
  }
}

function readDirSafe(dirPath) {
  try {
    return { ok: true, missing: false, entries: fs.readdirSync(dirPath, { withFileTypes: true }) };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { ok: false, missing: true, entries: [] };
    return { ok: false, missing: false, error: err && err.message ? err.message : String(err), entries: [] };
  }
}

function statIfPresent(targetPath) {
  try { return fs.lstatSync(targetPath); } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return null;
    throw err;
  }
}

function isContainedPath(rootDir, candidatePath) {
  const rel = path.relative(rootDir, candidatePath);
  return Boolean(rel) && !rel.startsWith('..') && !path.isAbsolute(rel);
}

const toPosix = (p) => p.split(path.sep).join('/');

function stripCommentsKeepLines(source) {
  const out = [];
  let state = 'code';
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i];
    const next = source[i + 1];
    if (state === 'line-comment') {
      if (ch === '\n') { out.push('\n'); state = 'code'; }
      continue;
    }
    if (state === 'block-comment') {
      if (ch === '*' && next === '/') { i += 1; state = 'code'; } else if (ch === '\n') out.push('\n');
      continue;
    }
    if (state === 'single' || state === 'double' || state === 'template') {
      out.push(ch);
      if (ch === '\\' && next !== undefined) { out.push(next); i += 1; }
      else if (state === 'single' && (ch === "'" || ch === '\n')) state = 'code';
      else if (state === 'double' && (ch === '"' || ch === '\n')) state = 'code';
      else if (state === 'template' && ch === '`') state = 'code';
      continue;
    }
    if (ch === '/' && next === '/') { i += 1; state = 'line-comment'; continue; }
    if (ch === '/' && next === '*') { i += 1; state = 'block-comment'; continue; }
    if (ch === "'") state = 'single';
    else if (ch === '"') state = 'double';
    else if (ch === '`') state = 'template';
    out.push(ch);
  }
  return out.join('');
}

function countEffectiveLoc(source) {
  let count = 0;
  for (const line of stripCommentsKeepLines(source).split(/\r?\n/)) {
    if (line.trim().length > 0) count += 1;
  }
  return count;
}

function extractImportSpecifiers(strippedSource) {
  const specs = [];
  const patterns = [
    /(?:^|[^\w.$])require\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g,
    /\b(?:import|export)\s+(?:[^'"]*?\s+from\s+)?(['"])([^'"\r\n]+)\1/g,
    /\bimport\s*\(\s*(['"`])([^'"`\r\n]+)\1\s*\)/g,
  ];
  for (const re of patterns) {
    let m;
    while ((m = re.exec(strippedSource)) !== null) specs.push(m[2]);
  }
  return specs;
}

function matchesBannedPackage(bareSpec) {
  for (const prefix of BANNED_PACKAGE_PREFIXES) {
    if (prefix.endsWith('/')) { if (bareSpec.startsWith(prefix)) return prefix; }
    else if (bareSpec === prefix || bareSpec.startsWith(`${prefix}/`)) return prefix;
  }
  return null;
}

function validateManifest(manifest, expectedPackId, packDir) {
  const violations = [];
  if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest)) {
    return { ok: false, violations: ['pack.json must be a JSON object'] };
  }
  if (typeof manifest.id !== 'string' || !KEBAB_ID_RE.test(manifest.id)) {
    violations.push(`manifest.id must be lowercase kebab-case (got "${manifest.id}")`);
  } else if (expectedPackId && manifest.id !== expectedPackId) {
    violations.push(`manifest.id "${manifest.id}" must match pack directory name "${expectedPackId}"`);
  }
  if (typeof manifest.version !== 'string' || !SEMVER_RE.test(manifest.version)) {
    violations.push(`manifest.version must be valid semver (got "${manifest.version}")`);
  }
  if (typeof manifest.name !== 'string' || manifest.name.trim().length < 3) {
    violations.push('manifest.name must be a non-empty string with at least 3 characters');
  }

  const entry = manifest.entry;
  const entrySegs = typeof entry === 'string' ? entry.split(/[\\/]/) : [];
  const badEntry = typeof entry !== 'string' || !entry.trim() || path.isAbsolute(entry)
    || entry.startsWith('/') || entry.startsWith('\\') || entry.includes('\0') || entrySegs.includes('..');
  if (badEntry) {
    violations.push(`manifest.entry must be a safe relative path inside packDir (got "${entry}")`);
  } else if (packDir) {
    const absPackDir = path.resolve(packDir);
    const absEntry = path.resolve(absPackDir, entry);
    if (!isContainedPath(absPackDir, absEntry)) {
      violations.push(`manifest.entry "${entry}" escapes pack directory`);
    } else {
      const readRes = readRegularFileSafe(absEntry);
      if (!readRes.ok) {
        violations.push(`manifest.entry "${entry}" is not a readable regular non-symlink file (${readRes.reason})`);
      } else {
        try {
          if (!isContainedPath(fs.realpathSync(absPackDir), fs.realpathSync(absEntry))) {
            violations.push(`manifest.entry "${entry}" resolves outside pack directory via symlink`);
          }
        } catch (err) {
          violations.push(`manifest.entry "${entry}" realpath verification failed: ${err.message}`);
        }
      }
    }
  }

  if (manifest.zeroEgress !== true) violations.push('manifest.zeroEgress must be strictly true');
  if (typeof manifest.standingThreshold !== 'number' || !Number.isFinite(manifest.standingThreshold)
    || manifest.standingThreshold < MIN_STANDING_THRESHOLD || manifest.standingThreshold > 1.0) {
    violations.push(`manifest.standingThreshold must be a number in [${MIN_STANDING_THRESHOLD}, 1.0]`);
  }
  if (!Array.isArray(manifest.requiredCoreParsers) || manifest.requiredCoreParsers.length === 0) {
    violations.push('manifest.requiredCoreParsers must be a non-empty array');
  } else {
    for (const p of manifest.requiredCoreParsers) {
      if (typeof p !== 'string' || !ALLOWED_CORE_PARSERS.has(p)) {
        violations.push(`manifest.requiredCoreParsers contains unsupported parser "${p}"`);
      }
    }
  }
  if (!Array.isArray(manifest.reportTemplates) || manifest.reportTemplates.length === 0) {
    violations.push('manifest.reportTemplates must be a non-empty array');
  } else {
    for (const fmt of manifest.reportTemplates) {
      if (typeof fmt !== 'string' || !ALLOWED_REPORT_FORMATS.has(fmt)) {
        violations.push(`manifest.reportTemplates contains unsupported format "${fmt}"`);
      }
    }
  }
  if (!Array.isArray(manifest.rules) || manifest.rules.length === 0) {
    violations.push('manifest.rules must be a non-empty array');
  } else {
    const seen = new Set();
    manifest.rules.forEach((rule, idx) => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule)) {
        violations.push(`manifest.rules[${idx}] must be an object`);
        return;
      }
      if (typeof rule.id !== 'string' || !KEBAB_ID_RE.test(rule.id)) {
        violations.push(`manifest.rules[${idx}].id must be lowercase kebab-case (got "${rule.id}")`);
      } else if (seen.has(rule.id)) {
        violations.push(`manifest.rules contains duplicate rule id "${rule.id}"`);
      } else seen.add(rule.id);
      if (typeof rule.defaultVerdict !== 'string' || !ALLOWED_DEFAULT_VERDICTS.has(rule.defaultVerdict)) {
        violations.push(`manifest.rules[${idx}].defaultVerdict must be ADVISORY, NOT CHECKED, or BLOCKED`);
      }
      // rule.standing is documentation only. defaultVerdict BLOCKED is a request: the audit gate
      // (bin/gatetest-audit.js) blocks only when the measured rule-standing ledger agrees, so a
      // manifest can neither grant nor be required to declare blocking standing.
    });
  }
  for (const field of MANIFEST_DEP_FIELDS) {
    if (Object.prototype.hasOwnProperty.call(manifest, field) && manifest[field] !== undefined) {
      violations.push(`pack.json must not declare external "${field}"`);
    }
  }
  return { ok: violations.length === 0, violations };
}

function validateSourceFile(absPackDir, fullPath, relPosix, violations) {
  const readRes = readRegularFileSafe(fullPath);
  if (!readRes.ok) {
    violations.push(`${relPosix}: unable to read regular file (${readRes.reason})`);
    return 0;
  }
  const lines = readRes.content.split(/\r?\n/);
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i].length > MAX_SOURCE_LINE_LENGTH) {
      violations.push(`${relPosix}:${i + 1}: line length ${lines[i].length} exceeds ${MAX_SOURCE_LINE_LENGTH} (anti-minification guard)`);
      break;
    }
  }
  const stripped = stripCommentsKeepLines(readRes.content);
  for (const check of FORBIDDEN_PATTERNS) {
    if (check.re.test(stripped)) violations.push(`${relPosix}: forbidden pattern (${check.name})`);
  }
  for (const spec of extractImportSpecifiers(stripped)) {
    if (spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..') {
      const target = path.resolve(path.dirname(fullPath), spec);
      if (isContainedPath(absPackDir, target)) continue;
      const fromPackRoot = toPosix(path.relative(absPackDir, target));
      if (!ALLOWED_PARENT_IMPORTS.has(fromPackRoot)) {
        violations.push(`${relPosix}: disallowed parent import "${spec}" (resolved "${fromPackRoot}")`);
      }
      continue;
    }
    const bare = spec.startsWith('node:') ? spec.slice(5) : spec;
    if (BANNED_NODE_BUILTINS.has(bare)) violations.push(`${relPosix}: banned Node builtin import "${spec}"`);
    else if (matchesBannedPackage(bare)) violations.push(`${relPosix}: banned external/parser package import "${spec}"`);
    else if (!ALLOWED_NODE_BUILTINS.has(bare)) violations.push(`${relPosix}: non-allowlisted import "${spec}"`);
  }
  return countEffectiveLoc(readRes.content);
}

function validatePackDirectory(packDir) {
  const absPackDir = path.resolve(packDir);
  const packId = path.basename(absPackDir);
  const violations = [];
  const rootStat = statIfPresent(absPackDir);
  if (!rootStat) return { ok: false, packId, loc: 0, manifest: null, violations: [`Pack directory missing: ${absPackDir}`] };
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return { ok: false, packId, loc: 0, manifest: null, violations: [`Pack path must be a real non-symlink directory: ${packId}`] };
  }

  const sourceFiles = [];
  const walk = (dir) => {
    const res = readDirSafe(dir);
    if (!res.ok) {
      violations.push(`Failed to read directory ${toPosix(path.relative(absPackDir, dir) || '.')}: ${res.error || 'unreadable'}`);
      return;
    }
    for (const entry of res.entries) {
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(absPackDir, full));
      if (entry.isSymbolicLink()) { violations.push(`${packId}/${rel}: symlinks are forbidden inside packs`); continue; }
      if (entry.name === 'node_modules') { violations.push(`${packId}/${rel}: nested node_modules is forbidden inside packs`); continue; }
      if (entry.name === 'package.json') { violations.push(`${packId}/${rel}: nested package.json is forbidden inside packs`); continue; }
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile() && SOURCE_EXT_RE.test(entry.name)) sourceFiles.push({ full, rel: `${packId}/${rel}` });
    }
  };
  walk(absPackDir);

  let manifest = null;
  const manifestRead = readRegularFileSafe(path.join(absPackDir, 'pack.json'));
  if (!manifestRead.ok) violations.push(`${packId}/pack.json: missing or invalid regular file (${manifestRead.reason})`);
  else {
    try { manifest = JSON.parse(manifestRead.content); } catch (err) { violations.push(`${packId}/pack.json: invalid JSON (${err.message})`); }
  }
  if (manifest !== null) {
    for (const v of validateManifest(manifest, packId, absPackDir).violations) violations.push(`${packId}: ${v}`);
  }

  let totalLoc = 0;
  for (const file of sourceFiles) totalLoc += validateSourceFile(absPackDir, file.full, file.rel, violations);
  if (totalLoc > MAX_PACK_LOC) violations.push(`${packId}: effective LOC ${totalLoc} exceeds maximum ${MAX_PACK_LOC}`);
  return { ok: violations.length === 0, packId, loc: totalLoc, manifest, violations };
}

function checkCoreIsolation(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const srcRoot = path.join(absRoot, 'src');
  const packsRoot = path.join(absRoot, 'packs');
  const violations = [];
  const walk = (dir) => {
    const res = readDirSafe(dir);
    if (!res.ok) return;
    for (const entry of res.entries) {
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) continue;
      if (entry.isDirectory()) { walk(full); continue; }
      if (!entry.isFile() || !SOURCE_EXT_RE.test(entry.name)) continue;
      const readRes = readRegularFileSafe(full);
      if (!readRes.ok) continue;
      const rel = toPosix(path.relative(absRoot, full));
      for (const spec of extractImportSpecifiers(stripCommentsKeepLines(readRes.content))) {
        const isRel = spec.startsWith('./') || spec.startsWith('../') || spec === '.' || spec === '..';
        const hitsPacks = isRel
          ? (() => { const t = path.resolve(path.dirname(full), spec); return t === packsRoot || isContainedPath(packsRoot, t); })()
          : (spec === 'packs' || spec.startsWith('packs/'));
        if (hitsPacks) violations.push(`${rel}: core source must not import from packs/ ("${spec}")`);
      }
    }
  };
  walk(srcRoot);
  return { ok: violations.length === 0, violations };
}

function validateAllPacks(repoRoot) {
  const absRoot = path.resolve(repoRoot);
  const coreIsolation = checkCoreIsolation(absRoot);
  const violations = [...coreIsolation.violations];
  const packs = [];
  const packsRoot = path.join(absRoot, 'packs');
  const dirRes = readDirSafe(packsRoot);
  if (dirRes.ok) {
    for (const entry of dirRes.entries) {
      if (entry.name === '_sdk' || entry.name.startsWith('.')) continue;
      const full = path.join(packsRoot, entry.name);
      const st = statIfPresent(full);
      if (!st) continue;
      if (entry.isSymbolicLink() || st.isSymbolicLink()) { violations.push(`packs/${entry.name}: symlinks are forbidden in packs/`); continue; }
      if (!st.isDirectory()) continue;
      const result = validatePackDirectory(full);
      packs.push(result);
      violations.push(...result.violations);
    }
  } else if (!dirRes.missing) {
    violations.push(`Failed to read packs/: ${dirRes.error || 'unreadable'}`);
  }
  return { ok: violations.length === 0, packs, coreIsolation, violations };
}

function definePack(definition) {
  if (!definition || typeof definition !== 'object' || Array.isArray(definition)) {
    throw new TypeError('definePack expects a pack definition object');
  }
  if (typeof definition.id !== 'string' || !KEBAB_ID_RE.test(definition.id)) {
    throw new TypeError(`definePack requires a lowercase kebab-case id (got "${definition.id}")`);
  }
  if (typeof definition.run !== 'function') {
    throw new TypeError(`definePack("${definition.id}") requires a run(context) function`);
  }
  return Object.freeze({ ...definition, __gatetestPack: true });
}

function loadValidatedPack(packDir, coreContext) {
  const audit = validatePackDirectory(packDir);
  if (!audit.ok) throw new Error(`Pack contract validation failed for "${audit.packId}":\n - ${audit.violations.join('\n - ')}`);
  const entryFull = path.resolve(path.resolve(packDir), audit.manifest.entry);
  const frozenCore = Object.freeze(coreContext && typeof coreContext === 'object' ? { ...coreContext } : {});
  const loaded = require(entryFull);
  const pack = typeof loaded === 'function' ? loaded(frozenCore) : loaded;
  if (!pack || typeof pack !== 'object' || typeof pack.run !== 'function') {
    throw new Error(`Pack "${audit.packId}" entry must export a definePack(...) object with a run() function`);
  }
  if (pack.id && pack.id !== audit.manifest.id) {
    throw new Error(`Pack export id "${pack.id}" does not match manifest id "${audit.manifest.id}"`);
  }
  return Object.freeze({
    id: audit.manifest.id,
    manifest: audit.manifest,
    loc: audit.loc,
    pack,
    coreContext: frozenCore,
    run: (scanInput) => pack.run({ ...frozenCore, ...(scanInput && typeof scanInput === 'object' ? scanInput : { target: scanInput }) }),
  });
}

module.exports = {
  MAX_PACK_LOC, MAX_SOURCE_LINE_LENGTH, MIN_STANDING_THRESHOLD,
  ALLOWED_CORE_PARSERS, ALLOWED_REPORT_FORMATS,
  validateManifest, validatePackDirectory, validateAllPacks,
  checkCoreIsolation, definePack, loadValidatedPack,
};
