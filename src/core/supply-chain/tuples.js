/**
 * Canonical dependency tuple parser (ADR-023 §6, GT-F.163 — Doctrine 4).
 * Single source of truth for normalized `(ecosystem, name, version, sourceFile)` tuples
 * across lockfiles and manifests (`policy.js`, `lockfile-drift.js`, `sbom.js`, `sbom-cyclonedx.js`).
 * Corrupt, truncated, binary, or unsupported inputs return `{ ok: false, tuples: [], parseErrors, notChecked }`.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { parseBunLock } = require('../lockfiles/bun-lock');
const { parseJsonText } = require('../json-text');

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isBadText = (s) => typeof s !== 'string' || s.includes('\0');
const mkTuple = (ecosystem, name, version, sourceFile, extra) => ({ ecosystem, name, version: version || '', sourceFile, ...extra });
const mkOk = (ecosystem, sourceFile, tuples, meta = null) => ({ ok: true, ecosystem, sourceFile, tuples, parseErrors: [], notChecked: null, meta });
const mkFail = (ecosystem, sourceFile, reason) => ({ ok: false, ecosystem, sourceFile, tuples: [], parseErrors: [reason], notChecked: reason, meta: null });

function readJsonObj(ecosystem, sourceFile, text, parser = JSON.parse) {
  try { const obj = parser(text); return isObj(obj) ? { obj } : { err: mkFail(ecosystem, sourceFile, `${sourceFile} is not a JSON object`) }; }
  catch (err) { return { err: mkFail(ecosystem, sourceFile, `${sourceFile} unreadable: ${err.message}`) }; }
}

function parsePackageLock(text, sourceFile = 'package-lock.json') {
  const { obj: lock, err } = readJsonObj('npm', sourceFile, text);
  if (err) return err;
  if (!isObj(lock.packages) && !isObj(lock.dependencies)) return mkFail('npm', sourceFile, `${sourceFile} has no packages table`);
  const tuples = [];
  const metaOf = (info, extra) => ({
    ...extra, ...(typeof info.integrity === 'string' && info.integrity ? { integrity: info.integrity } : {}),
    ...(info.dev ? { dev: true } : {}), ...(typeof info.license === 'string' && info.license ? { license: info.license } : {}),
  });
  if (isObj(lock.packages)) {
    for (const [key, info] of Object.entries(lock.packages)) {
      const i = key.lastIndexOf('node_modules/');
      if (i !== -1 && isObj(info)) tuples.push(mkTuple('npm', info.name || key.slice(i + 13), typeof info.version === 'string' ? info.version : '', sourceFile, metaOf(info, { path: key, ...(info.link ? { link: true } : {}) })));
    }
  } else {
    const walk = (deps) => {
      for (const [name, info] of Object.entries(deps || {})) {
        if (!isObj(info)) continue;
        const ver = typeof info.version === 'string' ? info.version : '';
        tuples.push(mkTuple('npm', name, ver, sourceFile, metaOf(info, /^(file|link|git|https?):/.test(ver) ? { isLocal: true } : {})));
        if (isObj(info.dependencies)) walk(info.dependencies);
      }
    };
    walk(lock.dependencies);
  }
  return mkOk('npm', sourceFile, tuples, { lock });
}

function parseYarnLock(text, sourceFile = 'yarn.lock') {
  const tuples = []; const specifierKeys = new Set();
  let header = null; let inMeta = false; let inBlock = false;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (line[0] === ' ' || line[0] === '\t') {
      if (!inBlock && !inMeta) return mkFail('npm', sourceFile, `${sourceFile} has unexpected indented line before any entry`);
      const v = header && /^\s+version:?\s+"?([^"\s]+)"?/.exec(line);
      if (v) { tuples.push(mkTuple('npm', header, v[1], sourceFile)); header = null; }
      else if (!header && tuples.length && !inMeta && !tuples[tuples.length - 1].integrity) {
        const ig = /^\s+integrity:?\s+"?([^"\s]+)"?/.exec(line);
        if (ig) tuples[tuples.length - 1].integrity = ig[1];
      }
      continue;
    }
    if (!line.endsWith(':')) return mkFail('npm', sourceFile, `${sourceFile} malformed entry line: ${trimmed.slice(0, 60)}`);
    if (header) return mkFail('npm', sourceFile, `${sourceFile} truncated entry for ${header} (missing version)`);
    const raw = line.slice(0, -1);
    if (raw.trim() === '__metadata') { inMeta = true; inBlock = false; continue; }
    inMeta = false; inBlock = true;
    for (const part of raw.split(',')) specifierKeys.add(part.trim().replace(/^"|"$/g, '').replace('@npm:', '@'));
    const first = raw.split(',')[0].trim().replace(/^"|"$/g, '');
    const at = first.lastIndexOf('@');
    header = at > 0 ? first.slice(0, at) : first;
  }
  return header ? mkFail('npm', sourceFile, `${sourceFile} truncated entry for ${header} (missing version)`) : mkOk('npm', sourceFile, tuples, { specifierKeys });
}

function parsePnpmLock(text, sourceFile = 'pnpm-lock.yaml') {
  const lines = text.split(/\r?\n/);
  if (lines.some((l) => l.trim() && !l.trim().startsWith('#')) && !lines.some((l) => /^lockfileVersion\s*:/.test(l))) return mkFail('npm', sourceFile, `${sourceFile} missing lockfileVersion header`);
  const hasImporters = lines.some((l) => /^importers:/.test(l));
  const tuples = []; const rootSpecifiers = new Map();
  let section = ''; let inRoot = !hasImporters; let curImp = null;
  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (line[0] !== ' ' && line[0] !== '\t') {
      if (!line.includes(':')) return mkFail('npm', sourceFile, `${sourceFile} malformed top-level YAML line`);
      const top = /^([A-Za-z][A-Za-z0-9_-]*):/.exec(line);
      section = top ? top[1] : '';
      if (section === 'importers' || hasImporters) inRoot = false;
      curImp = null; continue;
    }
    if (section === 'importers' && /^ {2}\.:\s*$/.test(line)) { inRoot = true; curImp = null; continue; }
    if (section === 'importers' && /^ {2}\S/.test(line)) { inRoot = false; curImp = null; continue; }
    if (inRoot) {
      const nm = /^\s+['"]?([^\s'":]+(?:\/[^\s'":]+)?)['"]?:\s*$/.exec(line);
      const sp = /^\s+specifier:\s*['"]?([^'"\s]+)['"]?\s*$/.exec(line);
      if (nm && !/^(dependencies|devDependencies|optionalDependencies|importers|specifier|version)$/.test(nm[1])) curImp = nm[1];
      if (sp && curImp) rootSpecifiers.set(curImp, sp[1]);
    }
    if (section !== 'packages' && section !== 'snapshots') continue;
    const m = /^ {2}'?\/?((?:@[^/@\s']+\/)?[^/@\s':]+)[@/]([^:'\s(]+)/.exec(line);
    if (m) { tuples.push(mkTuple('npm', m[1], m[2], sourceFile)); continue; }
    const r = /^ {4}resolution:\s*\{[^}]*\bintegrity:\s*['"]?([^,}'"\s]+)/.exec(line);
    if (r && tuples.length && !tuples[tuples.length - 1].integrity) tuples[tuples.length - 1].integrity = r[1];
  }
  return mkOk('npm', sourceFile, tuples, { rootSpecifiers });
}

function parseBunLockTuples(text, sourceFile = 'bun.lock') {
  const lock = parseBunLock(text);
  return lock.ok ? mkOk('npm', sourceFile, lock.packages.map((p) => mkTuple('npm', p.name, p.version, sourceFile, { path: p.path })), { workspaces: lock.workspaces, rawPackages: lock.packages }) : mkFail('npm', sourceFile, lock.reason);
}

function parseTomlLock(text, ecosystem, sourceFile) {
  const tuples = []; let cur = null; let inPkg = false; let inOther = false;
  const flush = () => {
    if (!cur) return null;
    if (!cur.name || !cur.version) return `${sourceFile} truncated [[package]] block`;
    tuples.push(mkTuple(ecosystem, cur.name, cur.version, sourceFile, cur.category ? { category: cur.category } : undefined));
    cur = null; return null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (/^\[\[package\]\]\s*(?:#.*)?$/.test(line)) { const err = flush(); if (err) return mkFail(ecosystem, sourceFile, err); cur = {}; inPkg = true; inOther = false; continue; }
    if (line.startsWith('[')) { if (!line.includes(']')) return mkFail(ecosystem, sourceFile, `${sourceFile} malformed TOML section header`); inPkg = false; inOther = true; continue; }
    if (inPkg && cur) {
      if (/^(?:name|version)\s*=\s*"[^"]*$/.test(line)) return mkFail(ecosystem, sourceFile, `${sourceFile} unterminated string in [[package]]`);
      const kv = /^(name|version|category)\s*=\s*"([^"]+)"/.exec(line);
      if (kv && !cur[kv[1]]) cur[kv[1]] = kv[2];
    } else if (!inOther && !/^[A-Za-z0-9_.-]+\s*=/.test(line)) return mkFail(ecosystem, sourceFile, `${sourceFile} malformed TOML line: ${line.slice(0, 60)}`);
  }
  const err = flush();
  return err ? mkFail(ecosystem, sourceFile, err) : mkOk(ecosystem, sourceFile, tuples);
}

function parseGoSum(text, sourceFile = 'go.sum') {
  const seen = new Set(); const tuples = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line) continue;
    const m = /^(\S+)\s+(v?[^\s/]+)(?:\/go\.mod)?\s+(\S+)$/.exec(line);
    if (!m || !/^v?\d/.test(m[2])) return mkFail('go', sourceFile, `${sourceFile} malformed entry: ${line.slice(0, 60)}`);
    const key = `${m[1]}@${m[2]}`;
    if (!seen.has(key)) { seen.add(key); tuples.push(mkTuple('go', m[1], m[2], sourceFile)); }
  }
  return mkOk('go', sourceFile, tuples);
}

function parseGemfileLock(text, sourceFile = 'Gemfile.lock') {
  const tuples = []; let sawSection = false; let hasContent = false;
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    hasContent = true;
    if (/^(?:GEM|GIT|PATH|PLATFORMS|DEPENDENCIES|CHECKSUMS|RUBY VERSION|BUNDLED WITH)\s*$/.test(line) || /^ {2,4}(?:specs|SPECS):\s*$/.test(line)) { sawSection = true; continue; }
    if (/^ {4}[A-Za-z0-9_.-]+\s+\([^)]*$/.test(line)) return mkFail('rubygems', sourceFile, `${sourceFile} truncated gem entry`);
    const m = /^ {4}([A-Za-z0-9_.-]+)\s+\(([^)]+)\)\s*$/.exec(line);
    if (m) tuples.push(mkTuple('rubygems', m[1], m[2], sourceFile));
  }
  return hasContent && !sawSection ? mkFail('rubygems', sourceFile, `${sourceFile} has no recognised Bundler sections`) : mkOk('rubygems', sourceFile, tuples);
}

function parseComposerLock(text, sourceFile = 'composer.lock') {
  const { obj: lock, err } = readJsonObj('packagist', sourceFile, text);
  if (err) return err;
  if (!Array.isArray(lock.packages) && !Array.isArray(lock['packages-dev'])) return mkFail('packagist', sourceFile, `${sourceFile} has no packages array`);
  const tuples = [];
  for (const p of lock.packages || []) if (isObj(p) && p.name) tuples.push(mkTuple('packagist', p.name, p.version, sourceFile));
  for (const p of lock['packages-dev'] || []) if (isObj(p) && p.name) tuples.push(mkTuple('packagist', p.name, p.version, sourceFile, { dev: true }));
  return mkOk('packagist', sourceFile, tuples);
}

const LOCKFILE_PARSERS = {
  'package-lock.json': (t, f) => parsePackageLock(t, f || 'package-lock.json'), 'yarn.lock': (t, f) => parseYarnLock(t, f || 'yarn.lock'),
  'pnpm-lock.yaml': (t, f) => parsePnpmLock(t, f || 'pnpm-lock.yaml'), 'bun.lock': (t, f) => parseBunLockTuples(t, f || 'bun.lock'),
  'poetry.lock': (t, f) => parseTomlLock(t, 'pypi', f || 'poetry.lock'), 'uv.lock': (t, f) => parseTomlLock(t, 'pypi', f || 'uv.lock'),
  'Cargo.lock': (t, f) => parseTomlLock(t, 'cargo', f || 'Cargo.lock'), 'go.sum': (t, f) => parseGoSum(t, f || 'go.sum'),
  'Gemfile.lock': (t, f) => parseGemfileLock(t, f || 'Gemfile.lock'), 'composer.lock': (t, f) => parseComposerLock(t, f || 'composer.lock'),
};

function parseLockfileTuples(sourceFile, text) {
  const fn = LOCKFILE_PARSERS[path.basename(String(sourceFile || ''))];
  if (!fn) return mkFail('unknown', sourceFile || '', `no extractor for ${sourceFile}`);
  return isBadText(text) ? mkFail('unknown', sourceFile, `${sourceFile} unreadable: binary or non-string content`) : fn(text, sourceFile);
}

const NPM_BLOCKS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
function parseJsonManifest(text, eco, sourceFile, blocks, filter = null) {
  const { obj: pkg, err } = isObj(text) ? { obj: text } : readJsonObj(eco, sourceFile, text, parseJsonText);
  if (err) return err;
  const tuples = [];
  for (const block of blocks) for (const [n, s] of Object.entries(pkg[block] || {})) if (!filter || filter(n)) tuples.push(mkTuple(eco, n, String(s), sourceFile, { block }));
  return mkOk(eco, sourceFile, tuples);
}
const extractNpmManifestTuples = (pkg, sourceFile = 'package.json') => parseJsonManifest(isObj(pkg) ? pkg : {}, 'npm', sourceFile, NPM_BLOCKS).tuples;
function parsePipManifest(text, sourceFile = 'requirements.txt') {
  const tuples = [];
  for (const raw of text.split(/\r?\n/)) {
    const clean = raw.split('#')[0].trim();
    if (!clean || clean.startsWith('-')) continue;
    const m = !/^[{<]/.test(clean) && !(clean.includes('[') && !clean.includes(']'))
      && /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(===?|!=|>=|<=|~=|==|>|<)?\s*([^\s;,\\]*)/.exec(clean);
    if (!m) return mkFail('pypi', sourceFile, `${sourceFile} malformed requirement line: ${clean.slice(0, 60)}`);
    const op = m[2] || ''; const ver = m[3] || '';
    tuples.push(mkTuple('pypi', m[1], ver, sourceFile, { block: 'requirements', pinned: (op === '==' || op === '===') && Boolean(ver) && !ver.includes('*'), ...(op ? { spec: `${op}${ver}` } : {}) }));
  }
  return mkOk('pypi', sourceFile, tuples);
}
function parsePyprojectManifest(text, sourceFile = 'pyproject.toml') {
  const tuples = []; let section = ''; let inArr = false;
  const addPep508 = (s) => { const m = /^\s*([A-Za-z0-9][A-Za-z0-9._-]*)\s*(?:\[[^\]]*\])?\s*(?:(?:===?|!=|>=|<=|~=|==|>|<)\s*([^\s;,'"]+))?/.exec(s); if (m) tuples.push(mkTuple('pypi', m[1], m[2] || '', sourceFile, { block: 'project.dependencies' })); };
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

const MANIFEST_PARSERS = {
  npm: (t, f) => parseJsonManifest(t, 'npm', f || 'package.json', NPM_BLOCKS),
  composer: (t, f) => parseJsonManifest(t, 'packagist', f || 'composer.json', ['require', 'require-dev'], (n) => n.includes('/')),
  pip: parsePipManifest, pyproject: parsePyprojectManifest, cargo: parseCargoManifest,
  go: (t, f) => scanLines(t, 'go', f || 'go.mod', 'require', /^(?:require\s+)?([a-z0-9.-]+\.[a-z]{2,}\/\S+)\s+(v\S+)/i, /\/\/.*$/,
    (s) => (/\S/.test(s.replace(/\/\/.*/g, '')) && !/^\s*(?:module|go|require|replace|exclude|retract|toolchain)\b/m.test(s) ? 'has no recognised go.mod directives' : null)),
  bundler: (t, f) => scanLines(t, 'rubygems', f || 'Gemfile', 'Gemfile', /^\s*gem\s+['"]([^'"]+)['"](?:\s*,\s*['"]([^'"]+)['"])?/, null,
    (s) => (/^\s*gem\s+['"][^'"]*$/m.test(s) ? 'has truncated gem declaration' : null)),
};
const MANIFEST_BY_FILE = { 'package.json': 'npm', 'composer.json': 'composer', 'requirements.txt': 'pip', 'pyproject.toml': 'pyproject', 'go.mod': 'go', 'Cargo.toml': 'cargo', Gemfile: 'bundler' };

function parseManifestTuples(kindOrFile, text, sourceFile) {
  const kind = MANIFEST_PARSERS[kindOrFile] ? kindOrFile : MANIFEST_BY_FILE[path.basename(String(kindOrFile || ''))];
  const file = sourceFile || kindOrFile || '';
  if (!kind) return mkFail('unknown', file, `manifest kind "${kindOrFile}" has no tuple extractor`);
  if ((kind !== 'npm' || !isObj(text)) && isBadText(text)) return mkFail(kind, file, `${file} unreadable: binary or non-string content`);
  return MANIFEST_PARSERS[kind](text, file);
}
const lockfilePackages = (file, text) => { const r = parseLockfileTuples(file, text); return r.ok ? r.tuples : { notChecked: r.notChecked }; };
const manifestPackages = (kind, text, sourceFile) => { const r = parseManifestTuples(kind, text, sourceFile); return r.ok ? r.tuples : { notChecked: r.notChecked }; };

function diffTuples(baseTuples, headTuples) {
  const bMap = new Map((baseTuples || []).map((t) => [`${t.ecosystem}:${t.name}`, t]));
  const hMap = new Map((headTuples || []).map((t) => [`${t.ecosystem}:${t.name}`, t]));
  const added = []; const changed = []; const removed = [];
  for (const [k, t] of hMap) {
    if (!bMap.has(k)) added.push(t);
    else if (bMap.get(k).version !== t.version || (t.integrity && bMap.get(k).integrity && bMap.get(k).integrity !== t.integrity)) changed.push({ before: bMap.get(k), after: t });
  }
  for (const [k, t] of bMap) if (!hMap.has(k)) removed.push(t);
  return { added, changed, removed };
}
function parseProjectTuples(projectRoot) {
  const tuples = []; const parsedFiles = []; const parseErrors = []; const notChecked = [];
  for (const file of Object.keys(LOCKFILE_PARSERS)) {
    const full = path.join(projectRoot, file);
    if (!fs.existsSync(full)) continue;
    let text;
    try { text = fs.readFileSync(full, 'utf8'); } catch (err) { const msg = `${file} unreadable: ${err.message}`; parseErrors.push(msg); notChecked.push({ file, reason: msg }); continue; }
    const res = parseLockfileTuples(file, text);
    if (!res.ok) { parseErrors.push(...res.parseErrors); notChecked.push({ file, reason: res.notChecked }); continue; }
    tuples.push(...res.tuples); parsedFiles.push(file);
  }
  return { tuples, parsedFiles, parseErrors, notChecked };
}

module.exports = { parseLockfileTuples, parseManifestTuples, parseProjectTuples, extractNpmManifestTuples, diffTuples, lockfilePackages, manifestPackages, LOCKFILE_PARSERS, MANIFEST_PARSERS, MANIFEST_BY_FILE };
