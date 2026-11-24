'use strict';

const { diagnosticText } = require('../diagnostic');

/**
 * bun.lock reader: the one definition (Doctrine 4). Bun >= 1.2 writes the lockfile as
 * text JSONC (trailing commas, comments allowed); `bun.lockb` is the older binary format
 * and is not read here. Pure: text in, result out.
 *
 *   parseBunLock(text) -> { ok: true, packages: [{ name, version, path }], workspaces: [{ path, name }] }
 *                      or { ok: false, reason }   (never an empty list standing in for "unreadable")
 *
 * `path` is the key in the lockfile's `packages` map (the install location, e.g. "web/zod").
 * A workspace package appears in `packages` with version "workspace:<dir>"; it is returned
 * as written so a caller decides, and also listed in `workspaces`.
 */

/** JSONC to JSON by a string-aware scan: drops // and block comments and trailing commas. */
function stripJsonc(text) {
  let out = '';
  let i = 0;
  const n = text.length;
  while (i < n) {
    const c = text[i];
    if (c === '"') {
      let j = i + 1;
      while (j < n && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
      if (j >= n) throw new Error('unterminated string');
      out += text.slice(i, j + 1);
      i = j + 1;
    } else if (c === '/' && text[i + 1] === '/') {
      while (i < n && text[i] !== '\n') i += 1;
    } else if (c === '/' && text[i + 1] === '*') {
      const end = text.indexOf('*/', i + 2);
      if (end < 0) throw new Error('unterminated comment');
      i = end + 2;
    } else if (c === ',') {
      let j = i + 1;
      while (j < n && /\s/.test(text[j])) j += 1;
      if (text[j] !== '}' && text[j] !== ']') out += ',';
      i += 1;
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** "name@version" or "@scope/name@version" -> { name, version }, or null. */
function splitIdent(ident) {
  if (typeof ident !== 'string') return null;
  const at = ident.indexOf('@', 1);
  if (at < 1) return null;
  return { name: ident.slice(0, at), version: ident.slice(at + 1) };
}

function parseBunLock(text) {
  let lock;
  try {
    lock = JSON.parse(stripJsonc(String(text).replace(/^\uFEFF/, '')));
  } catch (err) {
    return { ok: false, reason: 'bun.lock could not be parsed', diagnostic: diagnosticText(err) };
  }
  if (!lock || typeof lock !== 'object' || Array.isArray(lock)) return { ok: false, reason: 'bun.lock is not an object' };
  if (!lock.packages || typeof lock.packages !== 'object' || Array.isArray(lock.packages)) {
    return { ok: false, reason: 'bun.lock has no packages map' };
  }
  const packages = [];
  for (const [p, entry] of Object.entries(lock.packages)) {
    const id = splitIdent(Array.isArray(entry) ? entry[0] : null);
    if (id) packages.push({ name: id.name, version: id.version, path: p });
  }
  const ws = lock.workspaces && typeof lock.workspaces === 'object' ? lock.workspaces : {};
  const workspaces = Object.entries(ws).map(([p, w]) => ({ path: p, name: (w && typeof w.name === 'string') ? w.name : '' }));
  return { ok: true, packages, workspaces };
}

module.exports = { parseBunLock, stripJsonc };
