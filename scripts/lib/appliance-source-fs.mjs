// Safe source-tree readers for the appliance packager: O_NOFOLLOW + fstat + realpath containment,
// deterministic codepoint ordering, no symlinks. Split out of package-sovereign-appliance.mjs; behaviour unchanged.
import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';

const require = createRequire(import.meta.url);
const { isExcludedDir } = require('../../src/core/walk-excludes');


export const cmpCodepoints = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
export const taggedError = (msg, props) => Object.assign(new Error(msg), props);
export const toPosix = (root, full) => path.relative(root, full).split(path.sep).join('/');
export const isContained = (rootReal, targetReal) => targetReal === rootReal || targetReal.startsWith(rootReal.endsWith(path.sep) ? rootReal : `${rootReal}${path.sep}`);

export function readFileNoFollow(filePath, rootReal) {
  const fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw taggedError(`Not a regular file: ${filePath}`, { code: 'ENOTREG' });
    if (rootReal && !isContained(rootReal, fs.realpathSync(filePath))) throw taggedError(`Path escapes root: ${filePath}`, { code: 'EESCAPE' });
    return { buf: fs.readFileSync(fd), mode: st.mode };
  } finally {
    fs.closeSync(fd);
  }
}

export function writeFileNoFollow(filePath, data, mode) {
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_TRUNC | (fs.constants.O_NOFOLLOW || 0);
  const fd = fs.openSync(filePath, flags, mode);
  try {
    const buf = Buffer.isBuffer(data) ? data : Buffer.from(String(data), 'utf8');
    for (let off = 0; off < buf.length;) off += fs.writeSync(fd, buf, off, buf.length - off);
    fs.fchmodSync(fd, mode);
  } finally {
    fs.closeSync(fd);
  }
}

export function resolveSourceDir(rootReal, relDir, required) {
  const startAbs = path.join(rootReal, ...relDir.split('/'));
  let startStat;
  try { startStat = fs.lstatSync(startAbs); } catch (err) {
    if (!required && err && err.code === 'ENOENT') return null;
    throw taggedError(`Required source directory missing: ${relDir}`, { code: 'ENOENT' });
  }
  if (startStat.isSymbolicLink() || !startStat.isDirectory()) throw taggedError(`Invalid source directory: ${relDir}`, { code: 'ELOOP' });
  const startReal = fs.realpathSync(startAbs);
  if (!isContained(rootReal, startReal)) throw taggedError(`Source directory escapes root: ${relDir}`, { code: 'EESCAPE' });
  return startReal;
}

export function collectTreeFiles(rootReal, relDir, allowedExts, required) {
  const startReal = resolveSourceDir(rootReal, relDir, required);
  if (!startReal) return [];
  const collected = [];
  const walk = (curDir) => {
    for (const ent of fs.readdirSync(curDir, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name))) {
      const full = path.join(curDir, ent.name);
      if (ent.isSymbolicLink()) throw taggedError(`Symlink not permitted in source tree: ${full}`, { code: 'ELOOP' });
      if (ent.isDirectory()) {
        if (isExcludedDir(ent.name)) continue;
        const dirReal = fs.realpathSync(full);
        if (!isContained(rootReal, dirReal)) throw taggedError(`Directory escapes source root: ${full}`, { code: 'EESCAPE' });
        walk(dirReal);
      } else if (ent.isFile() && (!allowedExts || allowedExts.has(path.extname(ent.name).toLowerCase()))) {
        collected.push(toPosix(rootReal, full));
      }
    }
  };
  walk(startReal);
  return collected;
}

export function collectOptionalFiles(rootReal, relPaths) {
  const collected = [];
  for (const rel of relPaths) {
    const abs = path.join(rootReal, ...rel.split('/'));
    let fd;
    try { fd = fs.openSync(abs, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)); } catch (err) {
      if (err && err.code === 'ENOENT') continue;
      if (err && err.code === 'ELOOP') throw taggedError(`Symlink not permitted in source tree: ${rel}`, { code: 'ELOOP' });
      throw taggedError(`Optional source file unreadable: ${rel} (${err.code || err.message})`, { code: err && err.code ? err.code : 'EIO' });
    }
    try {
      if (!fs.fstatSync(fd).isFile()) throw taggedError(`Optional source path is not a regular file: ${rel}`, { code: 'ENOTREG' });
      if (!isContained(rootReal, fs.realpathSync(abs))) throw taggedError(`Optional source file escapes root: ${rel}`, { code: 'EESCAPE' });
      collected.push(rel);
    } finally { fs.closeSync(fd); }
  }
  return collected;
}
