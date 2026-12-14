/**
 * Pure lockfile parsers backing `src/core/supply-chain/tuples.js`.
 * Linear-time scanners, zero network calls, zero silent catches, and explicit
 * three-state failure (`ok: false, parseErrors, notChecked`) on corrupt inputs.
 */
'use strict';

const { parseBunLock } = require('../lockfiles/bun-lock');
const { parseJsonText } = require('../json-text');

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isBadText = (s) => typeof s !== 'string' || s.includes('\0');
const mkTuple = (ecosystem, name, version, sourceFile, extra) => ({ ecosystem, name, version: version || '', sourceFile, ...extra });
const mkOk = (ecosystem, sourceFile, tuples, meta = null) => ({ ok: true, ecosystem, sourceFile, tuples, parseErrors: [], notChecked: null, meta });
const mkFail = (ecosystem, sourceFile, reason, diagnostic) => ({
  ok: false, ecosystem, sourceFile, tuples: [], parseErrors: [reason], notChecked: reason, meta: null, ...(diagnostic ? { diagnostic } : {}),
});

function readJsonObj(ecosystem, sourceFile, text) {
  try {
    const obj = parseJsonText(text);
    return isObj(obj) ? { obj } : { err: mkFail(ecosystem, sourceFile, `${sourceFile} is not a JSON object`) };
  } catch (err) {
    return { err: mkFail(ecosystem, sourceFile, `${sourceFile} unreadable: ${err.message}`) };
  }
}

/** Count net `[`/`{` vs `]`/`}` outside TOML strings and `#` comments. */
function tomlBracketDelta(line) {
  let delta = 0; let quote = '';
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i];
    if (quote) {
      if (quote === '"' && c === '\\') { i += 1; continue; }
      if (c === quote) quote = '';
    } else if (c === '#') {
      break;
    } else if (c === '"' || c === "'") {
      quote = c;
    } else if (c === '[' || c === '{') {
      delta += 1;
    } else if (c === ']' || c === '}') {
      delta -= 1;
    }
  }
  return delta;
}

function parsePackageLock(text, sourceFile = 'package-lock.json') {
  const { obj: lock, err } = readJsonObj('npm', sourceFile, text);
  if (err) return err;
  if (!isObj(lock.packages) && !isObj(lock.dependencies)) return mkFail('npm', sourceFile, `${sourceFile} has no packages table`);
  const tuples = [];
  const metaOf = (info, extra) => ({
    ...extra,
    ...(typeof info.integrity === 'string' && info.integrity ? { integrity: info.integrity } : {}),
    ...(info.dev ? { dev: true } : {}),
    ...(typeof info.license === 'string' && info.license ? { license: info.license } : {}),
  });
  if (isObj(lock.packages)) {
    for (const [key, info] of Object.entries(lock.packages)) {
      const i = key.lastIndexOf('node_modules/');
      if (i !== -1 && isObj(info)) {
        tuples.push(mkTuple('npm', info.name || key.slice(i + 13), typeof info.version === 'string' ? info.version : '', sourceFile,
          metaOf(info, { path: key, ...(info.link ? { link: true } : {}) })));
      }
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
        const ig = /^ {2}integrity:?\s+"?([^"\s]+)"?/.exec(line);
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
  if (lines.some((l) => l.trim() && !l.trim().startsWith('#')) && !lines.some((l) => /^lockfileVersion\s*:/.test(l))) {
    return mkFail('npm', sourceFile, `${sourceFile} missing lockfileVersion header`);
  }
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
      const nm = /^\s+['"]?([^\s'":/]+(?:\/[^\s'":/]+)?)['"]?:\s*$/.exec(line);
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
  if (!lock.ok) return mkFail('npm', sourceFile, lock.reason, lock.diagnostic);
  return mkOk('npm', sourceFile, lock.packages.map((p) => mkTuple('npm', p.name, p.version, sourceFile, { path: p.path })), { workspaces: lock.workspaces, rawPackages: lock.packages });
}

function parseTomlLock(text, ecosystem, sourceFile) {
  const tuples = []; let cur = null; let inPkg = false; let inOther = false; let depth = 0;
  const flush = () => {
    if (!cur) return null;
    if (!cur.name) return `${sourceFile} truncated [[package]] block`;
    if (!cur.version) {
      if (cur.isVirtual) { cur = null; return null; }
      return `${sourceFile} truncated [[package]] block`;
    }
    tuples.push(mkTuple(ecosystem, cur.name, cur.version, sourceFile, cur.category ? { category: cur.category } : undefined));
    cur = null; return null;
  };
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (depth > 0) { depth = Math.max(0, depth + tomlBracketDelta(line)); continue; }
    if (/^\[\[package\]\]\s*(?:#.*)?$/.test(line)) {
      const err = flush(); if (err) return mkFail(ecosystem, sourceFile, err);
      cur = {}; inPkg = true; inOther = false; continue;
    }
    if (line.startsWith('[')) {
      if (!line.includes(']')) return mkFail(ecosystem, sourceFile, `${sourceFile} malformed TOML section header`);
      inPkg = false; inOther = true; continue;
    }
    if (inPkg && cur) {
      if (/^(?:name|version)\s*=\s*"[^"]*$/.test(line)) return mkFail(ecosystem, sourceFile, `${sourceFile} unterminated string in [[package]]`);
      const kv = /^(name|version|category)\s*=\s*"([^"]+)"/.exec(line);
      if (kv && !cur[kv[1]]) cur[kv[1]] = kv[2];
      else if (/^source\s*=\s*\{\s*(?:virtual|editable)\b/.test(line)) cur.isVirtual = true;
      depth = Math.max(0, depth + tomlBracketDelta(line));
    } else if (inOther || /^[A-Za-z0-9_.-]+\s*=/.test(line)) {
      depth = Math.max(0, depth + tomlBracketDelta(line));
    } else {
      return mkFail(ecosystem, sourceFile, `${sourceFile} malformed TOML line: ${line.slice(0, 60)}`);
    }
  }
  if (depth > 0) return mkFail(ecosystem, sourceFile, `${sourceFile} unterminated multi-line array or table`);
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
  const hasProd = Object.prototype.hasOwnProperty.call(lock, 'packages');
  const hasDev = Object.prototype.hasOwnProperty.call(lock, 'packages-dev');
  if ((!hasProd && !hasDev) || (hasProd && !Array.isArray(lock.packages)) || (hasDev && !Array.isArray(lock['packages-dev']))) {
    return mkFail('packagist', sourceFile, `${sourceFile} has invalid packages array`);
  }
  const tuples = [];
  for (const p of lock.packages || []) if (isObj(p) && p.name) tuples.push(mkTuple('packagist', p.name, p.version, sourceFile));
  for (const p of lock['packages-dev'] || []) if (isObj(p) && p.name) tuples.push(mkTuple('packagist', p.name, p.version, sourceFile, { dev: true }));
  return mkOk('packagist', sourceFile, tuples);
}

module.exports = {
  isObj, isBadText, mkTuple, mkOk, mkFail, readJsonObj,
  parsePackageLock, parseYarnLock, parsePnpmLock, parseBunLockTuples,
  parseTomlLock, parseGoSum, parseGemfileLock, parseComposerLock,
};
