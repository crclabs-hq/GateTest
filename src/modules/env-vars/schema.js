'use strict';
/**
 * A validated env schema (t3-env style):
 *   createEnv({ server: { X: z.string() }, client: {…}, shared: {…}, runtimeEnv: { X: process.env.X } })
 * The `runtimeEnv` map only hands values to the schema, so an entry is deferred to
 * it ONLY when
 *   - `createEnv` is IMPORTED from a validation package (`@t3-oss/env-*`): a
 *     function of that name defined in the file validates nothing,
 *   - a schema in the same call names the key, and
 *   - the read sits inside that object's own braces.
 * Required entries (no optional / default / nullish / catch) are reported once, at
 * the schema entry; an optional or defaulted one quiets the reads of its OWN
 * package only (`packageDirOf`). Server and client disagreeing: the stricter
 * (required) wins. A read the schema does not name is an ordinary read.
 */
const fs = require('fs');
const path = require('path');
const { ENV_KEY_RE } = require('./platform-env');

const SCHEMA_VALUE_RE = /^\s*(?:z|v|zod|Joi|yup)\s*\.\s*\w+/;
const SCHEMA_OPTIONAL_RE = /\.\s*(?:optional|default|nullish|catch|prefault)\s*\(|\boptional\s*\(|\bz\s*\.\s*undefined\b|\.\s*or\s*\(\s*z\s*\.\s*undefined/;
const VALIDATION_PACKAGE = '@t3-oss/env-';
const IMPORT_RE = /\bimport\s*(?:type\s*)?\{([^}]*)\}\s*from\s*(['"])(@t3-oss\/env-[\w-]+)\2/g;
const REQUIRE_RE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\(\s*(['"])(@t3-oss\/env-[\w-]+)\2\s*\)/g;

// The local names `createEnv` is imported under from a validation package.
function importedCreateEnv(raw, text) {
  const names = new Set();
  if (!raw.includes(VALIDATION_PACKAGE)) return names;
  for (const re of [IMPORT_RE, REQUIRE_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(raw)) !== null) {
      if (text[m.index] !== raw[m.index]) continue; // inside a comment or a string: not an import
      for (const part of m[1].split(',')) {
        const mm = /^\s*createEnv(?:\s+as\s+([A-Za-z_$][\w$]*))?\s*$/.exec(part.replace(/:/g, ' as '));
        if (mm) names.add(mm[1] || 'createEnv');
      }
    }
  }
  return names;
}

function parseSchemaBlock(ctx, s, open, close, entries) {
  const text = s.text;
  const raw = ctx.raw();
  const re = /[()[\]{},]/g;
  re.lastIndex = open + 1;
  let depth = 0;
  let from = open + 1;
  const take = (a, b) => {
    const seg = text.slice(a, b);
    const mm = /^\s*(?:([A-Z][A-Z0-9_]*|npm_config_[a-zA-Z0-9_]+)|(["'`])( +)\2)\s*:/.exec(seg);
    if (!mm) return;
    const keyAt = mm[1] ? a + mm[0].indexOf(mm[1]) : a + mm[0].indexOf(mm[2]) + 1;
    const key = mm[1] || raw.slice(keyAt, keyAt + mm[3].length);
    if (!ENV_KEY_RE.test(key)) return;
    const value = seg.slice(mm[0].length);
    if (!SCHEMA_VALUE_RE.test(value) || /process\.env/.test(value)) return;
    const required = !SCHEMA_OPTIONAL_RE.test(value);
    const had = entries.get(key);
    if (!had || (required && !had.required)) entries.set(key, { required, line: ctx.lineOf(keyAt) + 1 });
  };
  let m;
  while ((m = re.exec(text)) !== null && m.index < close) {
    const c = m[0];
    if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (depth === 0) { take(from, m.index); from = m.index + 1; }
  }
  take(from, close);
}

function buildSchema(ctx, s) {
  const text = s.text;
  const entries = new Map();
  const spans = [];
  const names = importedCreateEnv(s.raw, text);
  if (names.size === 0) return { entries, spans };
  const call = new RegExp(`(?<![\\w$.])(?:${[...names].map((n) => n.replace(/\$/g, '\\$')).join('|')})\\s*\\(`, 'g');
  let m;
  while ((m = call.exec(text)) !== null) {
    const open = m.index + m[0].length - 1;
    if (s.paren.get(open) === undefined) continue;
    let j = open + 1;
    while (j < open + 200 && /\s/.test(text[j] || '')) j += 1;
    const opts = text[j] === '{' ? s.atOpen.get(j) : undefined;
    if (opts === undefined || s.closeAt[opts] === -1) continue;
    const child = /\b(server|client|shared|runtimeEnv|experimental__runtimeEnv)\s*:\s*\{/g;
    const inner = text.slice(j + 1, s.closeAt[opts]);
    let c;
    while ((c = child.exec(inner)) !== null) {
      const bracePos = j + 1 + c.index + c[0].length - 1;
      const blk = s.atOpen.get(bracePos);
      if (blk === undefined || s.parent[blk] !== opts || s.closeAt[blk] === -1) continue;
      if (/runtimeEnv$/.test(c[1])) spans.push({ open: bracePos, close: s.closeAt[blk] });
      else parseSchemaBlock(ctx, s, bracePos, s.closeAt[blk], entries);
    }
  }
  return { entries, spans };
}

// The directory of the nearest `package.json` at or above `rel`, '' for the root
// (and for a file with none): the package a schema's optional entry speaks for.
function packageDirOf(projectRoot, rel, cache) {
  let dir = path.posix.dirname(rel.replace(/\\/g, '/'));
  const walked = [];
  let found = '';
  for (;;) {
    if (cache.has(dir)) { found = cache.get(dir); break; }
    walked.push(dir);
    if (dir !== '.' && fs.existsSync(path.join(projectRoot, dir, 'package.json'))) { found = dir; break; }
    if (dir === '.' || dir === '' || dir === '/') { found = ''; break; }
    dir = path.posix.dirname(dir);
  }
  for (const d of walked) cache.set(d, found);
  if (found === '.') found = '';
  return found;
}

module.exports = { buildSchema, packageDirOf, ENV_KEY_RE };
