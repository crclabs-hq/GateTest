'use strict';

/**
 * pnpm-lock.yaml reader (lockfileVersion 6 to 9): the one definition (Doctrine 4).
 * The repo ships no YAML dependency and the lockfile is machine-written in a tiny YAML
 * subset (block maps, flow maps and sequences, quoted keys, `#` comment lines), so this
 * is a purpose-built reader for that subset, not a general YAML parser. Anything outside
 * the subset throws, and the caller reports "not checked" (never an empty graph).
 *
 *   parsePnpmLock(text) -> { ok: true, documents, importers: [{ path, prod, dev, tooling }],
 *                            packages: [{ name, version, key, deps }] }
 *                       or { ok: false, reason }
 *
 * `prod` / `dev` are lists of package keys (`name@version`, peer suffix removed) the importer
 * depends on; `deps` are the keys one package depends on. Keys are directly comparable.
 */

const unquote = (s) => {
  const t = s.trim();
  if ((t.startsWith("'") && t.endsWith("'") && t.length >= 2)) return t.slice(1, -1).replace(/''/g, "'");
  if ((t.startsWith('"') && t.endsWith('"') && t.length >= 2)) return JSON.parse(t);
  return t;
};

/** Split `s` on top-level commas (outside quotes, braces and brackets). */
function splitFlat(s) {
  const out = []; let depth = 0; let q = ''; let cur = '';
  for (const ch of s) {
    if (q) { cur += ch; if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'") { q = ch; cur += ch; continue; }
    if (ch === '{' || ch === '[') depth += 1;
    if (ch === '}' || ch === ']') depth -= 1;
    if (ch === ',' && depth === 0) { out.push(cur); cur = ''; } else cur += ch;
  }
  if (cur.trim() !== '') out.push(cur);
  return out;
}

/** Index of the `:` that ends a mapping key (outside quotes, followed by space or end), or -1. */
function keyEnd(s) {
  let q = '';
  for (let i = 0; i < s.length; i += 1) {
    const ch = s[i];
    if (q) { if (ch === q) q = ''; continue; }
    if (ch === '"' || ch === "'") { q = ch; continue; }
    if (ch === ':' && (i === s.length - 1 || s[i + 1] === ' ')) return i;
  }
  return -1;
}

function scalar(s) {
  const t = s.trim();
  if (t.startsWith('{')) {
    const o = {};
    for (const part of splitFlat(t.slice(1, t.lastIndexOf('}')))) {
      const k = keyEnd(part.trim());
      if (k < 0) throw new Error(`bad flow map entry "${part.trim()}"`);
      o[unquote(part.trim().slice(0, k))] = scalar(part.trim().slice(k + 1));
    }
    return o;
  }
  if (t.startsWith('[')) return splitFlat(t.slice(1, t.lastIndexOf(']'))).map(scalar);
  return unquote(t.replace(/\s+#.*$/, ''));
}

/** Parse the lockfile subset into plain objects. Throws on anything outside it. */
function parseYamlSubset(text) {
  const lines = String(text).replace(/^\uFEFF/, '').split(/\r?\n/)
    .map((raw) => ({ raw, indent: raw.length - raw.trimStart().length, body: raw.trim() }))
    .filter((l) => l.body !== '' && !l.body.startsWith('#') && l.body !== '---');
  let pos = 0;
  const block = (indent) => {
    const first = lines[pos];
    if (first.body.startsWith('- ')) {
      const arr = [];
      while (pos < lines.length && lines[pos].indent === indent && lines[pos].body.startsWith('- ')) { arr.push(scalar(lines[pos].body.slice(2))); pos += 1; }
      return arr;
    }
    const obj = {};
    while (pos < lines.length && lines[pos].indent === indent) {
      const { body } = lines[pos];
      const k = keyEnd(body);
      if (k < 0) throw new Error(`unsupported YAML line ${pos + 1}: "${body.slice(0, 60)}"`);
      const key = unquote(body.slice(0, k)); const rest = body.slice(k + 1).trim();
      pos += 1;
      if (rest !== '') obj[key] = scalar(rest);
      else if (pos < lines.length && lines[pos].indent > indent) obj[key] = block(lines[pos].indent);
      else if (pos < lines.length && lines[pos].indent === indent && lines[pos].body.startsWith('- ')) obj[key] = block(indent);
      else obj[key] = null;
    }
    if (pos < lines.length && lines[pos].indent > indent) throw new Error(`unexpected indentation at line ${pos + 1}`);
    return obj;
  };
  if (lines.length === 0) throw new Error('empty YAML document');
  const root = block(lines[0].indent);
  if (pos < lines.length) throw new Error(`unparsed content at line ${pos + 1}`);
  return root;
}

/** `/@scope/name@1.2.3(peer@1)` (v6-v8) or `@scope/name@1.2.3(peer@1)` (v9) -> { name, version }, or null. */
function splitPnpmKey(raw) {
  const s = String(raw).replace(/^\//, '').replace(/\(.*$/, '');
  const at = s.indexOf('@', 1);
  if (at < 1) return null;
  const name = s.slice(0, at); const version = s.slice(at + 1);
  return /^\d/.test(version) ? { name, version } : null; // registry versions only; tarball/git/link keys are not packages
}

const depKey = (name, ver) => {
  const v = String(typeof ver === 'object' && ver ? ver.version : ver).replace(/\(.*$/, '');
  if (/^(link|file|workspace|portal):/.test(v)) return null;
  const npmAlias = /^npm:(.+)@(.+)$/.exec(v); // `alias: npm:real@1.0.0`
  if (npmAlias) return `${npmAlias[1]}@${npmAlias[2]}`;
  return `${name}@${v}`;
};

const depList = (map) => Object.entries(map && typeof map === 'object' ? map : {}).map(([n, v]) => depKey(n, v)).filter(Boolean);

/** One YAML document -> { merged: Map key -> Set deps, importers } or { reason }. */
function readDocument(doc, index) {
  const version = String(doc && doc.lockfileVersion !== undefined ? doc.lockfileVersion : '');
  const major = Number.parseInt(version, 10);
  if (!(major >= 6 && major <= 9)) return { reason: `pnpm lockfileVersion "${version || 'missing'}" is not supported (6 to 9) in document ${index + 1}` };
  const merged = new Map(); // name@version -> Set of dependency keys (peer variants merged)
  const integrity = new Map(); // name@version -> resolution.integrity
  for (const section of [doc.packages, doc.snapshots]) {
    for (const [rawKey, e] of Object.entries(section && typeof section === 'object' ? section : {})) {
      const id = splitPnpmKey(rawKey);
      if (!id) continue;
      const key = `${id.name}@${id.version}`;
      const set = merged.get(key) || new Set();
      for (const d of [e && e.dependencies, e && e.optionalDependencies].flatMap(depList)) set.add(d);
      merged.set(key, set);
      const sri = e && e.resolution && typeof e.resolution === 'object' ? e.resolution.integrity : null;
      if (typeof sri === 'string' && sri !== '' && !integrity.has(key)) integrity.set(key, sri);
    }
  }
  const roots = doc.importers && typeof doc.importers === 'object' ? doc.importers : { '.': doc };
  const importers = Object.entries(roots).map(([p, imp]) => ({
    path: p,
    prod: [imp.dependencies, imp.optionalDependencies].flatMap(depList),
    dev: depList(imp.devDependencies),
    // pnpm's own env document (packageManagerDependencies, configDependencies): tooling, not part of the shipped graph
    tooling: [imp.packageManagerDependencies, imp.configDependencies].flatMap(depList),
  }));
  return { merged, integrity, importers };
}

/** Every `---` separated document is read and merged; one that cannot be read makes the whole file not-ok, never a silent drop. */
function parsePnpmLock(text) {
  const chunks = String(text).replace(/^\uFEFF/, '').split(/^---[ \t]*$/m).filter((c) => c.trim() !== '');
  if (chunks.length === 0) return { ok: false, reason: 'pnpm-lock.yaml is empty' };
  const docs = [];
  for (let i = 0; i < chunks.length; i += 1) {
    let doc;
    try { doc = parseYamlSubset(chunks[i]); } catch (err) { return { ok: false, reason: `pnpm-lock.yaml document ${i + 1} of ${chunks.length} outside the supported YAML subset: ${err.message}` }; }
    const read = readDocument(doc, i);
    if (read.reason) return { ok: false, reason: read.reason };
    docs.push(read);
  }
  const merged = new Map();
  for (const d of docs) for (const [key, set] of d.merged) merged.set(key, new Set([...(merged.get(key) || []), ...set]));
  if (merged.size === 0) return { ok: false, reason: 'pnpm-lock.yaml has no packages map' };
  const integrity = new Map(docs.flatMap((d) => [...d.integrity]));
  const packages = [...merged.entries()].map(([key, set]) => {
    const at = key.indexOf('@', 1);
    return { key, name: key.slice(0, at), version: key.slice(at + 1), deps: [...set].filter((d) => d !== key), ...(integrity.has(key) ? { integrity: integrity.get(key) } : {}) };
  });
  return { ok: true, documents: docs.length, importers: docs.flatMap((d) => d.importers), packages };
}

module.exports = { parsePnpmLock, parseYamlSubset, splitPnpmKey };
