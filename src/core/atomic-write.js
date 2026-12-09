'use strict';

/**
 * Canonical fail-closed atomic file writer (Doctrine #4 — One Definition).
 * Rejects invalid/NUL paths, out-of-range modes, realRoot/rootDir escapes,
 * symlinked ancestor dirs (except exact Darwin OS root symlinks and caller realRoot
 * prefix), and symlinked/non-regular destinations; writes O_EXCL|O_NOFOLLOW sibling
 * temp, loops partial writes, fchmod + fsync + close in finally, atomic rename.
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const OPEN_FLAGS = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW || 0);
const DARWIN_SYS_SYMLINKS = new Set(['/tmp', '/var', '/etc']);
const codedError = (msg, code) => Object.assign(new Error(msg), { code });

function validateMode(value, name, label) {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0 || value > 0o777) {
    throw codedError(`Invalid ${name} for ${label}: must be an integer in 0..0o777`, 'EINVAL');
  }
  return value;
}

function normalizeOptions(optsOrMode) {
  const isNum = typeof optsOrMode === 'number';
  const raw = isNum ? { mode: optsOrMode } : (optsOrMode && typeof optsOrMode === 'object' ? optsOrMode : {});
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : 'output';
  const mode = (isNum || ('mode' in raw && raw.mode !== undefined)) ? validateMode(raw.mode, 'mode', label) : 0o600;
  const dirMode = ('dirMode' in raw && raw.dirMode !== undefined) ? validateMode(raw.dirMode, 'dirMode', label) : undefined;
  const encoding = typeof raw.encoding === 'string' && raw.encoding ? raw.encoding : 'utf8';
  const ensureDir = Boolean(raw.ensureDir);
  const realRoot = 'realRoot' in raw ? raw.realRoot : ('rootDir' in raw ? raw.rootDir : undefined);
  return { mode, dirMode, encoding, ensureDir, realRoot, label };
}

function isWithinRealRoot(canonRoot, candidateReal) {
  const normRoot = path.resolve(canonRoot);
  const normCand = path.resolve(candidateReal);
  if (normCand === normRoot) return true;
  const prefix = normRoot.endsWith(path.sep) ? normRoot : `${normRoot}${path.sep}`;
  return normCand.startsWith(prefix);
}

function isAllowedOsRootSymlink(dirPath) {
  return process.platform === 'darwin'
    && DARWIN_SYS_SYMLINKS.has(dirPath)
    && fs.realpathSync(dirPath) === `/private${dirPath}`;
}

function listAncestorsTopDown(absDir) {
  const chain = [];
  for (let cur = absDir; ;) {
    chain.push(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return chain.reverse();
}

function verifyExistingAncestors(absDir, allowedRootAncestors, label) {
  for (const comp of listAncestorsTopDown(absDir)) {
    const st = fs.lstatSync(comp);
    if (st.isSymbolicLink()) {
      const allowed = isAllowedOsRootSymlink(comp) || (allowedRootAncestors !== null && allowedRootAncestors.has(comp));
      if (!allowed) throw codedError(`Symlinked parent directory refused for ${label}: ${comp}`, 'ELOOP');
      if (!fs.statSync(comp).isDirectory()) throw codedError(`Parent path is not a directory for ${label}: ${comp}`, 'ENOTDIR');
    } else if (!st.isDirectory()) {
      throw codedError(`Parent path is not a directory for ${label}: ${comp}`, 'ENOTDIR');
    }
  }
}

function prepareParentDir(dir, { ensureDir, dirMode, canonRoot, allowedRootAncestors, label }) {
  const missingSegs = [];
  let existingAnc = dir;
  for (;;) {
    try { fs.lstatSync(existingAnc); break; } catch (err) {
      if (!err || err.code !== 'ENOENT') throw err;
      const parent = path.dirname(existingAnc);
      if (parent === existingAnc) throw err;
      missingSegs.unshift(path.basename(existingAnc));
      existingAnc = parent;
    }
  }
  verifyExistingAncestors(existingAnc, allowedRootAncestors, label);
  if (missingSegs.length > 0 && !ensureDir) throw codedError(`Parent directory does not exist for ${label}: ${dir}`, 'ENOENT');
  const existingReal = fs.realpathSync(existingAnc);
  if (canonRoot !== null) {
    const intended = missingSegs.length > 0 ? path.resolve(existingReal, ...missingSegs) : existingReal;
    if (!isWithinRealRoot(canonRoot, intended)) throw codedError(`Output path escapes allowed root for ${label}: ${dir}`, 'ERR_PATH_ESCAPE');
  }
  if (missingSegs.length === 0) return existingReal;
  fs.mkdirSync(dir, dirMode !== undefined ? { recursive: true, mode: dirMode } : { recursive: true });
  verifyExistingAncestors(dir, allowedRootAncestors, label);
  const canonDir = fs.realpathSync(dir);
  if (canonRoot !== null && !isWithinRealRoot(canonRoot, canonDir)) {
    throw codedError(`Output path escapes allowed root for ${label}: ${dir}`, 'ERR_PATH_ESCAPE');
  }
  return canonDir;
}

function assertDestinationSafe(targetPath, label) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch (err) { if (err && err.code === 'ENOENT') return; throw err; }
  if (st.isSymbolicLink()) throw codedError(`Symlink destination refused for ${label}: ${targetPath}`, 'ELOOP');
  if (st.isDirectory()) throw codedError(`${label} destination must be a regular file: ${targetPath}`, 'EISDIR');
  if (!st.isFile()) throw codedError(`${label} destination must be a regular file: ${targetPath}`, 'ERR_NON_REGULAR_FILE');
}

function writeAllSync(fd, buf) {
  let offset = 0;
  while (offset < buf.length) {
    const written = fs.writeSync(fd, buf, offset, buf.length - offset);
    if (written <= 0) throw codedError('Short write while writing atomic output', 'EIO');
    offset += written;
  }
}

function writeFileAtomic(outPath, content, optsOrMode) {
  const opts = normalizeOptions(optsOrMode);
  if (typeof outPath !== 'string' || !outPath.trim() || outPath.includes('\0')) throw codedError(`Invalid ${opts.label} path`, 'EINVAL');
  const payload = Buffer.isBuffer(content) ? content : (typeof content === 'string' ? Buffer.from(content, opts.encoding) : null);
  if (!payload) throw new TypeError(`${opts.label} content must be a string or Buffer`);

  const abs = path.resolve(outPath);
  const baseName = path.basename(abs);
  if (!baseName) throw codedError(`${opts.label} destination must be a regular file: ${abs}`, 'EISDIR');
  let canonRoot = null;
  let allowedRootAncestors = null;
  if (opts.realRoot !== undefined) {
    if (typeof opts.realRoot !== 'string' || !opts.realRoot.trim() || opts.realRoot.includes('\0')) throw codedError(`Invalid realRoot for ${opts.label}`, 'EINVAL');
    const resolvedRoot = path.resolve(opts.realRoot);
    canonRoot = fs.realpathSync(resolvedRoot);
    allowedRootAncestors = new Set(listAncestorsTopDown(resolvedRoot));
  }
  const canonDir = prepareParentDir(path.dirname(abs), { ...opts, canonRoot, allowedRootAncestors });
  const targetPath = path.join(canonDir, baseName);
  assertDestinationSafe(targetPath, opts.label);

  const tmpPath = path.join(canonDir, `.${baseName.slice(0, 120)}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`);
  let fd; let renamed = false; let primaryErr = null;
  try {
    fd = fs.openSync(tmpPath, OPEN_FLAGS, opts.mode);
    writeAllSync(fd, payload);
    fs.fchmodSync(fd, opts.mode);
    fs.fsyncSync(fd);
    fs.closeSync(fd); fd = undefined;
    assertDestinationSafe(targetPath, opts.label);
    fs.renameSync(tmpPath, targetPath);
    renamed = true;
    return abs;
  } catch (err) { primaryErr = err; throw err; } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch (cErr) { if (primaryErr) primaryErr.closeError = cErr.code || cErr.message; }
    }
    if (!renamed) {
      try { fs.unlinkSync(tmpPath); } catch (uErr) { if (uErr && uErr.code !== 'ENOENT' && primaryErr) primaryErr.cleanupError = uErr.code || uErr.message; }
    }
  }
}

const writeFileAtomicNoFollow = (destPath, content, labelOrOpts) => writeFileAtomic(destPath, content, typeof labelOrOpts === 'string' ? { label: labelOrOpts } : labelOrOpts);

module.exports = { writeFileAtomic, writeFileAtomicNoFollow, isWithinRealRoot };
