/**
 * Canonical dependency tuple resolver (ADR-023 §6, GT-F.163 — Doctrine 4).
 * Single source of truth for normalized `(ecosystem, name, version, sourceFile)` tuples
 * across lockfiles and manifests (`policy.js`, `lockfile-drift.js`, `sbom.js`, `sbom-cyclonedx.js`).
 * Corrupt, truncated, binary, oversized, or unsupported inputs return explicit
 * `{ ok: false, tuples: [], parseErrors, notChecked }` — never a silent empty list.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const {
  isObj, isBadText, mkTuple, mkOk, mkFail, readJsonObj,
  parsePackageLock, parseYarnLock, parsePnpmLock, parseBunLockTuples,
  parseTomlLock, parseGoSum, parseGemfileLock, parseComposerLock,
} = require('./tuple-parsers');

const NPM_BLOCKS = Object.freeze(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']);
const MAX_PROJECT_LOCKFILE_BYTES = 20 * 1024 * 1024;
const nullTable = (entries) => Object.freeze(Object.assign(Object.create(null), entries));

/* ---------------------------------------------------------------- manifest parsers */

function parseJsonManifest(text, eco, sourceFile, blocks, filter = null) {
  const { obj: pkg, err } = isObj(text) ? { obj: text } : readJsonObj(eco, sourceFile, text);
  if (err) return err;
  const tuples = [];
  for (const block of blocks) {
    const section = pkg[block];
    if (section === undefined || section === null) continue;
    if (!isObj(section)) return mkFail(eco, sourceFile, `${sourceFile} "${block}" must be a JSON object`);
    for (const [n, s] of Object.entries(section)) if (!filter || filter(n)) tuples.push(mkTuple(eco, n, String(s), sourceFile, { block }));
  }
  return mkOk(eco, sourceFile, tuples);
}

function stripTrailingPipOptions(line) {
  const tokens = line.trim().split(/\s+/);
  while (tokens.length > 1) {
    const last = tokens[tokens.length - 1];
    if (/^--(?:hash|config-settings|global-option|install-option)=\S+$/.test(last)) { tokens.pop(); continue; }
    if (tokens.length > 2 && /^--(?:hash|config-settings|global-option|install-option)$/.test(tokens[tokens.length - 2])) { tokens.pop(); tokens.pop(); continue; }
    break;
  }
  return tokens.join(' ');
}

function parsePipManifest(text, sourceFile = 'requirements.txt') {
  const tuples = [];
  for (const raw of text.split(/\r?\n/)) {
    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('-')) continue;
    if (/^(?:(?:git|hg|svn|bzr)\+|https?:\/\/|file:\/\/)/i.test(trimmed)) {
      const egg = /#egg=([A-Za-z0-9][A-Za-z0-9._-]*)/.exec(trimmed);
      if (egg) tuples.push(mkTuple('pypi', egg[1], '', sourceFile, { block: 'requirements', pinned: false, spec: trimmed }));
      continue;
    }
    const clean = stripTrailingPipOptions(trimmed.split('#')[0].replace(/\\$/, '').trim());
    if (!clean || /^(?:\.\.?(?:\[[A-Za-z0-9._,\s-]+\])?|\.\.?\/[^\s]+|\/[^\s]+)$/.test(clean)) continue;
    const direct = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s*\[[A-Za-z0-9._,\s-]+\])?\s*@\s*(\S+)(?:\s*;.*)?$/.exec(clean);
    if (direct) { tuples.push(mkTuple('pypi', direct[1], '', sourceFile, { block: 'requirements', pinned: false, spec: `@ ${direct[2]}` })); continue; }
    const reqPart = clean.split(';')[0].trim();
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s*\[[A-Za-z0-9._,\s-]+\])?(?:\s*(===?|!=|>=|<=|~=|==|>|<)\s*([A-Za-z0-9.*+_!-]+)(?:\s*,\s*(?:===?|!=|>=|<=|~=|==|>|<)\s*[A-Za-z0-9.*+_!-]+)*)?$/.exec(reqPart);
    if (!m) return mkFail('pypi', sourceFile, `${sourceFile} malformed requirement line: ${clean.slice(0, 60)}`);
    const op = m[2] || ''; const ver = m[3] || '';
    tuples.push(mkTuple('pypi', m[1], ver, sourceFile, { block: 'requirements', pinned: (op === '==' || op === '===') && Boolean(ver) && !ver.includes('*'), ...(op ? { spec: `${op}${ver}` } : {}) }));
  }
  return mkOk('pypi', sourceFile, tuples);
}

function parsePyprojectManifest(text, sourceFile = 'pyproject.toml') {
  const tuples = []; let section = ''; let inArr = false;
  const addPep508 = (s) => { const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)(?:\s*\[[^\]]*\])?(?:\s*(?:===?|!=|>=|<=|~=|==|>|<)\s*([^\s;,'"]+))?/.exec(s); if (m) tuples.push(mkTuple('pypi', m[1], m[2] || '', sourceFile, { block: 'project.dependencies' })); };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    if (inArr) { for (const q of line.matchAll(/["']([^"']+)["']/g)) addPep508(q[1]); if (line.includes(']')) inArr = false; continue; }
    if (line.startsWith('[')) { if (!line.includes(']')) return mkFail('pypi', sourceFile, `${sourceFile} malformed TOML section header`); section = line.replace(/^\[+|\]+$/g, '').trim(); continue; }
    if (section === 'project' && /^dependencies\s*=\s*\[/.test(line)) {
      const rest = line.slice(line.indexOf('[') + 1);
      for (const q of rest.matchAll(/["']([^"']+)["']/g)) addPep508(q[1]);
      if (!rest.includes(']')) inArr = true;
    } else if (/^tool\.poetry(?:\.group\.[^.]+)?\.(?:dev-)?dependencies$/.test(section)) {
      const kv = /^"?([A-Za-z0-9][A-Za-z0-9._-]*)"?\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/.exec(line);
      if (kv && kv[1].toLowerCase() !== 'python') tuples.push(mkTuple('pypi', kv[1], kv[2] || kv[3] || '', sourceFile, { block: section }));
    }
  }
  return inArr ? mkFail('pypi', sourceFile, `${sourceFile} unterminated dependencies array`) : mkOk('pypi', sourceFile, tuples);
}

function scanLines(text, ecosystem, sourceFile, block, re, stripComment = null, validate = null) {
  if (validate) { const err = validate(text); if (err) return mkFail(ecosystem, sourceFile, `${sourceFile} ${err}`); }
  const tuples = [];
  for (const raw of text.split(/\r?\n/)) { const m = re.exec(stripComment ? raw.replace(stripComment, '').trim() : raw); if (m) tuples.push(mkTuple(ecosystem, m[1], m[2] || '', sourceFile, { block })); }
  return mkOk(ecosystem, sourceFile, tuples);
}

function parseCargoManifest(text, sourceFile = 'Cargo.toml') {
  const tuples = []; let inDeps = false;
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.split('#')[0].trim();
    if (!line) continue;
    if (line.startsWith('[')) { if (!line.includes(']')) return mkFail('cargo', sourceFile, `${sourceFile} malformed TOML section header`); inDeps = /(^|\.)(dev-|build-)?dependencies$/.test(line.replace(/^\[+|\]+$/g, '').trim()); continue; }
    if (!inDeps) continue;
    const m = /^([A-Za-z0-9_-]+)\s*=\s*(?:"([^"]*)"|\{[^}]*version\s*=\s*"([^"]*)")/.exec(line) || /^([A-Za-z0-9_-]+)\s*=/.exec(line);
    if (m) tuples.push(mkTuple('cargo', m[1], m[2] || m[3] || '', sourceFile, { block: 'dependencies' }));
  }
  return mkOk('cargo', sourceFile, tuples);
}

/* ---------------------------------------------------------------- canonical registries */

const LOCKFILE_PARSERS = nullTable({
  'package-lock.json': (t, f) => parsePackageLock(t, f || 'package-lock.json'),
  'yarn.lock': (t, f) => parseYarnLock(t, f || 'yarn.lock'),
  'pnpm-lock.yaml': (t, f) => parsePnpmLock(t, f || 'pnpm-lock.yaml'),
  'bun.lock': (t, f) => parseBunLockTuples(t, f || 'bun.lock'),
  'poetry.lock': (t, f) => parseTomlLock(t, 'pypi', f || 'poetry.lock'),
  'uv.lock': (t, f) => parseTomlLock(t, 'pypi', f || 'uv.lock'),
  'Cargo.lock': (t, f) => parseTomlLock(t, 'cargo', f || 'Cargo.lock'),
  'go.sum': (t, f) => parseGoSum(t, f || 'go.sum'),
  'Gemfile.lock': (t, f) => parseGemfileLock(t, f || 'Gemfile.lock'),
  'composer.lock': (t, f) => parseComposerLock(t, f || 'composer.lock'),
});

const MANIFEST_PARSERS = nullTable({
  npm: (t, f) => parseJsonManifest(t, 'npm', f || 'package.json', NPM_BLOCKS),
  composer: (t, f) => parseJsonManifest(t, 'packagist', f || 'composer.json', ['require', 'require-dev'], (n) => n.includes('/')),
  pip: parsePipManifest,
  pyproject: parsePyprojectManifest,
  cargo: parseCargoManifest,
  go: (t, f) => scanLines(t, 'go', f || 'go.mod', 'require', /^(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/\S+)\s+(v\S+)/i, /\/\/.*$/,
    (s) => (/\S/.test(s.replace(/\/\/.*/g, '')) && !/^\s*(?:module|go|require|replace|exclude|retract|toolchain)\b/m.test(s) ? 'has no recognised go.mod directives' : null)),
  bundler: (t, f) => scanLines(t, 'rubygems', f || 'Gemfile', 'Gemfile', /^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/, null,
    (s) => (/^\s*gem\s+['"][^'"]*$/m.test(s) ? 'has truncated gem declaration' : null)),
});

const MANIFEST_BY_FILE = nullTable({
  'package.json': 'npm', 'composer.json': 'composer', 'requirements.txt': 'pip',
  'pyproject.toml': 'pyproject', 'go.mod': 'go', 'Cargo.toml': 'cargo', Gemfile: 'bundler',
});

function parseLockfileTuples(sourceFile, text) {
  const fn = LOCKFILE_PARSERS[path.basename(String(sourceFile || ''))];
  if (typeof fn !== 'function') return mkFail('unknown', sourceFile || '', `no extractor for ${sourceFile}`);
  return isBadText(text) ? mkFail('unknown', sourceFile, `${sourceFile} unreadable: binary or non-string content`) : fn(text, sourceFile);
}

function parseManifestTuples(kindOrFile, text, sourceFile) {
  const key = String(kindOrFile || '');
  const kind = typeof MANIFEST_PARSERS[key] === 'function' ? key : MANIFEST_BY_FILE[path.basename(key)];
  const file = sourceFile || key;
  if (!kind || typeof MANIFEST_PARSERS[kind] !== 'function') return mkFail('unknown', file, `manifest kind "${kindOrFile}" has no tuple extractor`);
  if ((kind !== 'npm' || !isObj(text)) && isBadText(text)) return mkFail(kind, file, `${file} unreadable: binary or non-string content`);
  return MANIFEST_PARSERS[kind](text, file);
}

function extractNpmManifestTuples(pkg, sourceFile = 'package.json') {
  const res = parseJsonManifest(isObj(pkg) ? pkg : {}, 'npm', sourceFile, NPM_BLOCKS);
  return res.ok ? res.tuples : [];
}

const lockfilePackages = (file, text) => { const r = parseLockfileTuples(file, text); return r.ok ? r.tuples : { notChecked: r.notChecked }; };
const manifestPackages = (kind, text, sourceFile) => { const r = parseManifestTuples(kind, text, sourceFile); return r.ok ? r.tuples : { notChecked: r.notChecked }; };

function diffTuples(baseTuples, headTuples) {
  const bMap = new Map((baseTuples || []).map((t) => [`${t.ecosystem}:${t.name}`, t]));
  const hMap = new Map((headTuples || []).map((t) => [`${t.ecosystem}:${t.name}`, t]));
  const added = []; const changed = []; const removed = [];
  for (const [k, t] of hMap) {
    if (!bMap.has(k)) {
      added.push(t);
    } else {
      const prev = bMap.get(k);
      if (prev.version !== t.version || (prev.integrity || '') !== (t.integrity || '')) changed.push({ before: prev, after: t });
    }
  }
  for (const [k, t] of bMap) if (!hMap.has(k)) removed.push(t);
  return { added, changed, removed };
}

function parseProjectTuples(projectRoot, { maxBytes = MAX_PROJECT_LOCKFILE_BYTES } = {}) {
  const tuples = []; const parsedFiles = []; const parseErrors = []; const notChecked = [];
  for (const file of Object.keys(LOCKFILE_PARSERS)) {
    const full = path.join(projectRoot, file);
    if (!fs.existsSync(full)) continue;
    let text;
    try {
      const stat = fs.statSync(full);
      if (stat.size > maxBytes) {
        const msg = `${file} exceeds size cap (${stat.size} > ${maxBytes} bytes)`;
        parseErrors.push(msg); notChecked.push({ file, reason: msg }); continue;
      }
      text = fs.readFileSync(full, 'utf8');
    } catch (err) {
      const msg = `${file} unreadable: ${err.message}`;
      parseErrors.push(msg); notChecked.push({ file, reason: msg }); continue;
    }
    const res = parseLockfileTuples(file, text);
    if (!res.ok) { parseErrors.push(...res.parseErrors); notChecked.push({ file, reason: res.notChecked }); continue; }
    tuples.push(...res.tuples); parsedFiles.push(file);
  }
  return { tuples, parsedFiles, parseErrors, notChecked };
}

module.exports = {
  parseLockfileTuples, parseManifestTuples, parseProjectTuples, extractNpmManifestTuples,
  diffTuples, lockfilePackages, manifestPackages, LOCKFILE_PARSERS, MANIFEST_PARSERS, MANIFEST_BY_FILE,
  MAX_PROJECT_LOCKFILE_BYTES,
};
