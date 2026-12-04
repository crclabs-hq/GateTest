/**
 * Pure, bounded parsers for ecosystem lockfiles and pinned manifests used by cveFeed.
 *
 * Each parser accepts a `readLock(absPath)` callback (bounded by LOCKFILE_MAX_BYTES)
 * and runs in linear time with zero network calls or dynamic regex compilation.
 */
'use strict';

const fs = require('fs');
const path = require('path');
const { stripXmlComments } = require('./lockfile-coverage');

const RUBY_PLATFORM_RE = /-(?:x86_64|x86|x64|arm64|aarch64|arm|universal|java|jruby|mswin\d*|mingw\d*|cygwin|darwin|linux|freebsd|solaris)(?:-.*)?$/i;
const DEV_REQ_FILE_RE = /(?:^|[-_.])(dev|test|tests|testing|docs|doc|lint|ci)(?:[-_.]|\.txt$)/;

/** Linear-time removal of `<tag ...>...</tag>` (or `<tag/>`) blocks. */
function stripXmlBlock(text, tag) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  let out = '';
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(open, pos);
    if (start === -1) { out += text.slice(pos); break; }
    const afterOpen = text[start + open.length];
    if (afterOpen && !/[\s>/]/.test(afterOpen)) {
      out += text.slice(pos, start + open.length);
      pos = start + open.length;
      continue;
    }
    out += text.slice(pos, start);
    const gt = text.indexOf('>', start + open.length);
    if (gt === -1) break;
    if (text[gt - 1] === '/') { pos = gt + 1; continue; }
    const end = text.indexOf(close, gt + 1);
    if (end === -1) break;
    pos = end + close.length;
  }
  return out;
}

/** Linear-time extraction of inner contents of `<tag ...>...</tag>` blocks. */
function extractXmlBlocks(text, tag) {
  const open = `<${tag}`;
  const close = `</${tag}>`;
  const blocks = [];
  let pos = 0;
  while (pos < text.length) {
    const start = text.indexOf(open, pos);
    if (start === -1) break;
    const afterOpen = text[start + open.length];
    if (afterOpen && !/[\s>/]/.test(afterOpen)) { pos = start + open.length; continue; }
    const gt = text.indexOf('>', start + open.length);
    if (gt === -1) break;
    if (text[gt - 1] === '/') { pos = gt + 1; continue; }
    const end = text.indexOf(close, gt + 1);
    if (end === -1) break;
    blocks.push(text.slice(gt + 1, end));
    pos = end + close.length;
  }
  return blocks;
}

function xmlTag(block, tag) {
  const found = extractXmlBlocks(block, tag);
  if (!found.length || found[0].includes('<')) return '';
  return found[0].trim();
}

function resolveMavenProp(value, props, depth = 0) {
  if (!value || depth >= 4 || !value.includes('${')) return (value || '').trim();
  const next = value.replace(/\$\{([A-Za-z0-9_.-]+)\}/g, (match, key) => (
    props.has(key) ? props.get(key) : match
  ));
  return next === value ? next.trim() : resolveMavenProp(next, props, depth + 1);
}

function isDevRequirementsPath(reqPath) {
  return DEV_REQ_FILE_RE.test(path.basename(reqPath).toLowerCase());
}

/** Locate the 1-based line number of a Maven `groupId:artifactId` entry inside `pom.xml`. */
function lineOfPom(lines, depName) {
  const [group, artifact] = depName.includes(':') ? depName.split(':') : ['', depName];
  const tag = `<artifactId>${artifact}</artifactId>`;
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].includes(tag)) continue;
    const win = lines.slice(Math.max(0, i - 3), i + 4).join('\n');
    if (!group || win.includes(`<groupId>${group}</groupId>`)) return i + 1;
  }
  for (let i = 0; i < lines.length; i++) if (lines[i].includes(tag)) return i + 1;
  return null;
}

function parseGoSum(root, readLock) {
  const sumPath = path.join(root, 'go.sum');
  if (!fs.existsSync(sumPath)) return [];
  try {
    const text = readLock(sumPath);
    if (text === null) return [];
    const seen = new Set();
    const deps = [];
    for (const line of text.split(/\r?\n/)) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 2) continue;
      const version = parts[1].split('/')[0].replace(/^v/, '');
      const key = `${parts[0]}@${version}`;
      if (seen.has(key)) continue;
      seen.add(key);
      deps.push({ ecosystem: 'Go', name: parts[0], version, file: sumPath });
    }
    return deps;
  } catch { return []; }
}

function parseGoMod(root, readLock) {
  const modPath = path.join(root, 'go.mod');
  if (!fs.existsSync(modPath)) return [];
  try {
    const text = readLock(modPath);
    if (text === null) return [];
    const seen = new Set();
    const deps = [];
    let inRequire = false;
    const add = (rawName, rawVer) => {
      const name = rawName.replace(/^"|"$/g, '');
      const version = rawVer.replace(/\)$/, '').replace(/^v/, '');
      const key = `${name}@${version}`;
      if (name && version && !seen.has(key)) {
        seen.add(key);
        deps.push({ ecosystem: 'Go', name, version, file: modPath });
      }
    };
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, '').trim();
      if (!line) continue;
      if (inRequire) {
        if (line === ')') { inRequire = false; continue; }
        const parts = line.split(/\s+/);
        if (parts.length >= 2 && /^v\d/.test(parts[1])) add(parts[0], parts[1]);
        continue;
      }
      if (/^require\s*\(\s*$/.test(line)) { inRequire = true; continue; }
      const single = /^require\s+(?:\(\s*)?(\S+)\s+(v\d\S*)/.exec(line);
      if (single) add(single[1], single[2]);
    }
    return deps;
  } catch { return []; }
}

function parseCargoLock(root, readLock) {
  const lockPath = path.join(root, 'Cargo.lock');
  if (!fs.existsSync(lockPath)) return [];
  try {
    const content = readLock(lockPath);
    if (content === null) return [];
    const deps = [];
    for (const block of content.split('[[package]]').slice(1)) {
      const nameM = block.match(/name\s*=\s*"([^"]+)"/);
      const verM = block.match(/version\s*=\s*"([^"]+)"/);
      if (nameM && verM) deps.push({ ecosystem: 'crates.io', name: nameM[1], version: verM[1], file: lockPath });
    }
    return deps;
  } catch { return []; }
}

function parseGemfileLock(root, readLock) {
  const lockPath = path.join(root, 'Gemfile.lock');
  if (!fs.existsSync(lockPath)) return [];
  try {
    const content = readLock(lockPath);
    if (content === null) return [];
    const deps = [];
    let inSpecs = false;
    for (const line of content.split(/\r?\n/)) {
      if (line.trim() === 'GEM' || line.trim() === 'specs:') { inSpecs = true; continue; }
      if (inSpecs && line.trim() === '') inSpecs = false;
      if (!inSpecs) continue;
      const m = line.match(/^\s{4}(\S+)\s+\(([^)]+)\)/);
      if (m) {
        const version = m[2].replace(RUBY_PLATFORM_RE, '');
        if (version) deps.push({ ecosystem: 'RubyGems', name: m[1], version, file: lockPath });
      }
    }
    return deps;
  } catch { return []; }
}

function parsePipRequirements(root, readLock) {
  const reqPaths = [];
  try {
    const entries = fs.readdirSync(root, { withFileTypes: true });
    reqPaths.push(...entries.filter((e) => e.isFile() && /^requirements[^/]*\.txt$/i.test(e.name)).map((e) => path.join(root, e.name)).sort());
    const reqDir = path.join(root, 'requirements');
    if (entries.some((e) => e.isDirectory() && e.name === 'requirements')) {
      reqPaths.push(...fs.readdirSync(reqDir, { withFileTypes: true }).filter((e) => e.isFile() && /\.txt$/i.test(e.name)).map((e) => path.join(reqDir, e.name)).sort());
    }
  } catch { return []; }

  const deps = [];
  for (const reqPath of reqPaths) {
    try {
      const text = readLock(reqPath);
      if (text === null) continue;
      const dev = isDevRequirementsPath(reqPath);
      const relLabel = path.relative(root, reqPath).split(path.sep).join('/');
      for (const line of text.split(/\r?\n/)) {
        const trimmed = line.split('#')[0].trim();
        if (!trimmed || trimmed.startsWith('-')) continue;
        const m = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9_.-]*)\s*(?:\[[^\]]*\])?\s*===?\s*([^\s;\\,]+)/);
        if (!m || m[2].includes('*')) continue;
        deps.push({ ecosystem: 'PyPI', name: m[1], version: m[2], file: reqPath, ...(dev ? { dev: true, devWhy: `${relLabel} is a dev/test requirements file` } : {}) });
      }
    } catch { /* error-ok — unreadable requirements file — no PyPI deps to match */ }
  }
  return deps;
}

function parsePomXml(root, readLock) {
  const pomPath = path.join(root, 'pom.xml');
  if (!fs.existsSync(pomPath)) return [];
  const raw = readLock(pomPath);
  if (raw === null) return [];
  const clean = stripXmlComments(raw);
  const props = new Map();

  const parent = extractXmlBlocks(clean, 'parent')[0] || '';
  const parentVer = xmlTag(parent, 'version');
  const parentGrp = xmlTag(parent, 'groupId');
  if (parentVer) props.set('project.parent.version', parentVer);
  if (parentGrp) props.set('project.parent.groupId', parentGrp);

  let topXml = clean;
  for (const tag of ['profiles', 'build', 'reporting', 'dependencyManagement', 'dependencies', 'properties', 'parent']) topXml = stripXmlBlock(topXml, tag);
  const projVer = xmlTag(topXml, 'version') || parentVer;
  const projGrp = xmlTag(topXml, 'groupId') || parentGrp;
  if (projVer) { props.set('project.version', projVer); props.set('pom.version', projVer); }
  if (projGrp) { props.set('project.groupId', projGrp); props.set('pom.groupId', projGrp); }

  const mainXml = stripXmlBlock(stripXmlBlock(stripXmlBlock(clean, 'profiles'), 'build'), 'reporting');
  for (const propBlock of extractXmlBlocks(mainXml, 'properties')) {
    const re = /<([A-Za-z0-9_.-]+)>([^<]*)<\/\1>/g;
    let m;
    while ((m = re.exec(propBlock)) !== null) {
      const val = m[2].trim();
      if (val) props.set(m[1], val);
    }
  }

  const managed = new Map();
  for (const dm of extractXmlBlocks(mainXml, 'dependencyManagement')) {
    for (const blk of extractXmlBlocks(dm, 'dependency')) {
      const body = stripXmlBlock(blk, 'exclusions');
      const g = resolveMavenProp(xmlTag(body, 'groupId'), props);
      const a = resolveMavenProp(xmlTag(body, 'artifactId'), props);
      const v = resolveMavenProp(xmlTag(body, 'version'), props);
      if (g && a && v && !g.includes('${') && !a.includes('${') && !v.includes('${')) managed.set(`${g}:${a}`, v);
    }
  }

  const deps = [];
  for (const blk of extractXmlBlocks(stripXmlBlock(mainXml, 'dependencyManagement'), 'dependency')) {
    const body = stripXmlBlock(blk, 'exclusions');
    const g = resolveMavenProp(xmlTag(body, 'groupId'), props);
    const a = resolveMavenProp(xmlTag(body, 'artifactId'), props);
    if (!g || !a || g.includes('${') || a.includes('${')) continue;
    const coord = `${g}:${a}`;
    const rawVer = xmlTag(body, 'version');
    const version = rawVer ? resolveMavenProp(rawVer, props) : (managed.get(coord) || '');
    if (!version || version.includes('${') || /^[[(]/.test(version) || version.includes(',')) continue;
    const scope = resolveMavenProp(xmlTag(body, 'scope'), props).toLowerCase();
    deps.push({ ecosystem: 'Maven', name: coord, version, file: pomPath, ...(scope === 'test' ? { dev: true, devWhy: 'pom.xml marks scope test' } : {}) });
  }
  return deps;
}

module.exports = {
  parseGoSum, parseGoMod, parseCargoLock, parseGemfileLock, parsePipRequirements,
  parsePomXml, lineOfPom, isDevRequirementsPath, stripXmlComments,
};
