'use strict';

/**
 * yarn.lock reader, classic (v1) and berry (v2+): the one definition (Doctrine 4).
 * Both write one entry per resolved package, headed by its descriptors (`name@range`, comma separated,
 * quoted when they hold special characters), followed by two-space-indented fields. Pure: text in, result out.
 *
 *   parseYarnLock(text) -> { ok: true, flavor: 'classic' | 'berry', entries: [{ name, version, descriptors, deps }],
 *                            workspaces: [{ name, deps }] }
 *                       or { ok: false, reason }
 *
 * `descriptors` are `name@range` strings as written (berry keeps its `npm:` protocol); `deps` are
 * `{ name, range }` pairs. A berry workspace entry (`name@workspace:path`) is returned in `workspaces`, not `entries`.
 */

const DEP_GROUPS = new Set(['dependencies', 'optionalDependencies']);

function unq(s) {
  const t = s.trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) { try { return JSON.parse(t); } catch { return t.slice(1, -1); } } // error-ok: a malformed quote falls back to the raw text
  return t;
}

/** Split `a, "b c"` on commas outside quotes. */
function splitDescriptors(s) {
  const out = []; let q = false; let cur = '';
  for (const ch of s) {
    if (ch === '"') q = !q;
    if (ch === ',' && !q) { out.push(unq(cur)); cur = ''; } else cur += ch;
  }
  if (cur.trim() !== '') out.push(unq(cur));
  return out;
}

/** `name@range` -> { name, range } (a scope's leading @ is part of the name). */
function splitDescriptor(d) {
  const at = d.indexOf('@', 1);
  return at < 1 ? null : { name: d.slice(0, at), range: d.slice(at + 1) };
}

/** One dependency line: berry `name: range` or classic `name "range"`; null when it is neither. */
function parseDepLine(body) {
  const q = body.startsWith('"') ? body.indexOf('"', 1) : -1;
  const nameEnd = q > 0 ? q + 1 : body.search(/[\s:]/);
  if (nameEnd < 1) return null;
  const name = unq(body.slice(0, nameEnd));
  const range = unq(body.slice(nameEnd).replace(/^\s*:?\s*/, ''));
  return name && range ? { name, range } : null;
}

function parseYarnLock(text) {
  const src = String(text).replace(/^\uFEFF/, '');
  const flavor = /^__metadata:/m.test(src) ? 'berry' : 'classic';
  const entries = []; const workspaces = [];
  let cur = null; let group = null;
  const flush = () => {
    if (!cur) return;
    const first = cur.descriptors.map(splitDescriptor).find(Boolean);
    if (first && /@workspace:/.test(cur.descriptors[0])) workspaces.push({ name: first.name, deps: cur.deps });
    else if (first && cur.version) entries.push({ name: first.name, version: cur.version, descriptors: cur.descriptors, deps: cur.deps });
    cur = null;
  };
  for (const raw of src.split(/\r?\n/)) {
    if (raw.trim() === '' || raw.trimStart().startsWith('#')) continue;
    const indent = raw.length - raw.trimStart().length; const body = raw.trim();
    if (indent === 0) {
      flush(); group = null;
      if (body.endsWith(':') && !body.startsWith('__metadata')) cur = { descriptors: splitDescriptors(body.slice(0, -1)), version: '', deps: [] };
    } else if (cur && indent === 2) {
      const field = /^"?([A-Za-z]+)"?:?\s*(.*)$/.exec(body);
      group = field && DEP_GROUPS.has(field[1]) && field[2] === '' ? field[1] : null;
      const v = /^version:?\s+(.+)$/.exec(body);
      if (v) cur.version = unq(v[1]);
    } else if (cur && indent === 4 && group) {
      const d = parseDepLine(body);
      if (d) cur.deps.push(d);
    }
  }
  flush();
  if (entries.length === 0 && workspaces.length === 0) return { ok: false, reason: 'yarn.lock has no package entries' };
  return { ok: true, flavor, entries, workspaces };
}

module.exports = { parseYarnLock, splitDescriptor };
