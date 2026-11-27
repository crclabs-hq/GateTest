#!/usr/bin/env node
'use strict';
/**
 * Generates src/core/rule-class-table.json: what a RULE CLASS id may carry.
 *
 * A finding's rule identity (src/core/rule-identity.js) can embed the scanned
 * repository: `dependencies:wildcard:bundler:solid_queue` names a dependency.
 * Telemetry uploads and /noise publishes the CLASS id only
 * (`dependencies:wildcard:bundler`), computed by src/core/rule-class-id.js
 * from the table this script writes.
 *
 * The table is read off the source: every string or template literal under
 * src/ shaped like an id (`module:rule:${expr}:...`) is split into segments.
 *   - a literal segment is part of the rule vocabulary and may be uploaded;
 *   - a `${...}` segment is customer-derived (a path, a package, a host, an
 *     env name) and is dropped, UNLESS its head (the template up to and
 *     including that segment) is listed in ENUM_HEADS: a value from one of our
 *     own rule tables, uploaded when it has the shape of a rule token.
 * A new constructor therefore cannot leak by being added: its dynamic segments
 * are dropped until someone reads the expression and lists it here.
 * tests/rule-class-id.test.js regenerates the table and compares.
 *
 * Usage: node scripts/generate-rule-class-table.js [--write|--check]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const TABLE_PATH = path.join(SRC, 'core', 'rule-class-table.json');

// Heads whose dynamic segment is a value from one of OUR rule tables (a rule
// code, a verdict), never read from the scanned tree or its config. Each was
// traced to a fixed table in our code (listed in the PR that last changed this).
// NOT here, because the scanned repo's own config names the value: the explorer
// viewport name (.gatetest.json explorerConfig.viewports) and the ai-guardrails
// scenario id (modules.aiGuardrails.scenarios).
const ENUM_HEADS = Object.freeze([
  'ai-guardrails:${r.verdict}',
  'bash-safety:${rule.code}',
  'compat:css:${feature}',
  'compat:css:vendor-only:${feature}',
  'compat:js:${api}',
  'cookie-sec:${f.id}',
  'cookie-sec:${rule.id}',
  'crawl:error:${type}',
  'data:pii:${type}',
  'estate:${o.verdict}',
  'estate:${t.rule}',
  'fake-fix:pattern:${id}',
  'forensicStub:${h.rule}',
  'noSlop:${h.rule}',
  'redos:${legacy}',
  'redos:${shape}',
  'security:${f.rule}',
  'security:${pattern.name}',
  'security:${spec.id}',
  'seo:${tag}',
  'tls-security:${hit.id}',
  "tls-security:${hit.id || 'tls-bypass'}",
  'tls-security:${rule.id}',
  'web-headers:${f.id}',
  'wp-malware:${pattern.name}',
  'wp-theme:${badEntry.status}',
]);

const STATIC_OK = /^[A-Za-z0-9_.@*-]*$/;
const ROOT_OK = /^[A-Za-z][A-Za-z0-9-]{1,39}$/;
const TOKEN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (/\.(js|cjs|mjs)$/.test(e.name)) out.push(p);
  }
  return out;
}

/** Split on ':' outside `${...}`. Returns null when the braces do not balance. */
function splitSegments(text) {
  const segs = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '$' && text[i + 1] === '{') { depth++; cur += '${'; i++; continue; }
    if (depth > 0 && ch === '{') { depth++; cur += ch; continue; }
    if (depth > 0 && ch === '}') { depth--; cur += ch; continue; }
    if (ch === ':' && depth === 0) { segs.push(cur); cur = ''; continue; }
    cur += ch;
  }
  if (depth !== 0) return null;
  segs.push(cur);
  return segs;
}

const isDynamic = (seg) => seg.includes('${');
const staticPart = (seg) => seg.replace(/\$\{[^}]*\}/g, '');

/**
 * Every string and template literal body in a JS source, in order. A real
 * scanner (comments, regex literals, nested templates), because a stray quote
 * in a comment or a regex desynchronises a pattern match for the rest of the file.
 */
function literalsOf(src) {
  const out = [];
  const REGEX_AFTER = /[(,=:[!&|?{};+\-*%<>~^]/;
  let i = 0;
  let prev = '';
  function template() {
    let body = '';
    i++;
    while (i < src.length && src[i] !== '`') {
      if (src[i] === '\\') { body += src.slice(i, i + 2); i += 2; continue; }
      if (src[i] === '$' && src[i + 1] === '{') {
        const start = i;
        i += 2;
        scan(true);
        body += src.slice(start, i);
        continue;
      }
      body += src[i++];
    }
    i++;
    out.push(body);
  }
  function scan(inExpr) {
    let depth = 0;
    while (i < src.length) {
      const ch = src[i];
      if (ch === '/' && src[i + 1] === '/') { while (i < src.length && src[i] !== '\n') i++; continue; }
      if (ch === '/' && src[i + 1] === '*') { const e = src.indexOf('*/', i + 2); i = e < 0 ? src.length : e + 2; continue; }
      if (ch === '`') { template(); prev = '`'; continue; }
      if (ch === "'" || ch === '"') {
        let body = '';
        i++;
        while (i < src.length && src[i] !== ch && src[i] !== '\n') {
          if (src[i] === '\\') { body += src.slice(i, i + 2); i += 2; continue; }
          body += src[i++];
        }
        i++;
        out.push(body);
        prev = ch;
        continue;
      }
      if (ch === '/' && (prev === '' || REGEX_AFTER.test(prev))) {
        i++;
        let cls = false;
        while (i < src.length && (src[i] !== '/' || cls) && src[i] !== '\n') {
          if (src[i] === '\\') { i += 2; continue; }
          if (src[i] === '[') cls = true;
          else if (src[i] === ']') cls = false;
          i++;
        }
        i++;
        prev = ')';
        continue;
      }
      if (inExpr && ch === '{') depth++;
      if (inExpr && ch === '}') { if (depth === 0) { i++; return; } depth--; }
      if (!/\s/.test(ch)) prev = ch;
      i++;
    }
  }
  scan(false);
  return out;
}

/** The id-shaped literals of one source text: arrays of segments. */
function constructorsOf(text) {
  const found = [];
  for (const body of literalsOf(text)) {
    if (!body.includes(':') || body.length > 200) continue;
    const segs = splitSegments(body);
    if (!segs || segs.length < 2) continue;
    if (!ROOT_OK.test(segs[0])) continue;
    if (segs.some((s) => !STATIC_OK.test(staticPart(s)))) continue;
    if (segs.slice(1).some((s) => s === '')) continue;
    found.push(segs);
  }
  return found;
}

/**
 * Ids built from constants of OUR OWN code rather than written out as a literal:
 *   - `<language>:<pattern>` and `<language>:summary` (universal-checker.js builds
 *     `${spec.name}:${p.name}:${file}:${line}` from LANGUAGE_SPECS: the language
 *     names and pattern names are our specs, never read from the scanned tree);
 *   - `<module>:not-checked` (base-module.js `_notChecked` builds
 *     `${this.name}:not-checked`; module names are the registry's keys).
 * Importing the specs and the registry keeps one definition of each list.
 */
function ownConstants() {
  const out = [];
  const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
  for (const [lang, spec] of Object.entries(LANGUAGE_SPECS)) {
    if (!ROOT_OK.test(lang)) continue;
    out.push([lang, 'summary']);
    for (const p of spec.patterns || []) if (p && TOKEN.test(p.name)) out.push([lang, p.name]);
  }
  const { BUILT_IN_MODULES } = require('../src/core/registry');
  for (const name of Object.keys(BUILT_IN_MODULES)) if (ROOT_OK.test(name)) out.push([name, 'not-checked']);
  return out;
}

/** `addCheck('api-routes-no-cache', ...)`: a one-segment id is a root with no children. */
function singleSegmentIds(text) {
  const out = new Set();
  const re = /\.addCheck\(\s*(['"])([A-Za-z][A-Za-z0-9-]{1,39})\1\s*,/g;
  let m;
  while ((m = re.exec(text))) out.add(m[2]);
  return [...out];
}

/**
 * Every distinct constructor under src/, as its segment list, sorted. A
 * constructor found under src/modules/ marks its root as a module's id prefix.
 */
function extractConstructors(srcDir = SRC) {
  const seen = new Map();
  // Files whose id literals are emitted checks: the modules, the per-language rule
  // tables, and the two core files that name rules the registry keys on.
  const emitters = ['modules', 'core/language-rules'].map((d) => path.join(srcDir, d) + path.sep);
  const emitterFiles = ['core/confidence.js', 'core/rule-identity.js'].map((f) => path.join(srcDir, f));
  // Rule tables a module reads its enum values from live in src/core/*rules*.js.
  const ruleTables = walk(path.join(srcDir, 'core')).filter((f) => /rules?[^/]*\.js$/.test(f) && !f.includes(`${path.sep}language-rules${path.sep}`));
  const fileVocab = new Map();
  const rootFiles = new Map();
  for (const f of walk(srcDir)) {
    const text = fs.readFileSync(f, 'utf8');
    const inModules = emitters.some((d) => f.startsWith(d)) || emitterFiles.includes(f);
    fileVocab.set(f, vocabOf(text));
    const found = constructorsOf(text);
    if (inModules) for (const name of singleSegmentIds(text)) found.push(Object.assign([name], { fromModule: true }));
    for (const segs of found) {
      const key = segs.join(':');
      const prior = seen.get(key);
      const entry = prior || segs;
      if (inModules || (prior && prior.fromModule)) entry.fromModule = true;
      seen.set(key, entry);
      if (!rootFiles.has(segs[0])) rootFiles.set(segs[0], new Set());
      rootFiles.get(segs[0]).add(f);
    }
  }
  for (const segs of ownConstants()) {
    const key = segs.join(':');
    const entry = seen.get(key) || segs;
    entry.fromModule = true;
    seen.set(key, entry);
  }
  const list = [...seen.values()].sort((a, b) => (a.join(':') < b.join(':') ? -1 : 1));
  // An enum value is accepted only if it is a token OUR source spells: a string
  // literal in a file that emits the root, or in a core rule table. A value the
  // scanned repo supplies is not in our source.
  list.vocab = new Map();
  for (const [root, files] of rootFiles) {
    const v = new Set();
    for (const f of [...files, ...ruleTables]) for (const t of fileVocab.get(f) || []) v.add(t);
    list.vocab.set(root, [...v].sort());
  }
  return list;
}

/** The kebab-case rule tokens a source file spells in string literals. */
function vocabOf(text) {
  const out = new Set();
  for (const body of literalsOf(text)) {
    for (const part of body.split(':')) if (TOKEN.test(part)) out.add(part);
  }
  return out;
}

function node() { return {}; }

/** The table: { c: {literal: node}, w: enum child, x: customer child, m: root is a module id prefix } per node. */
function buildTable(constructors, enumHeads = ENUM_HEADS) {
  const enums = new Set(enumHeads);
  const root = node();
  const usedHeads = new Set();
  const conflicts = [];
  for (const segs of constructors) {
    let cur = root;
    cur.c = cur.c || {};
    cur = cur.c[segs[0]] = cur.c[segs[0]] || node();
    if (segs.fromModule) cur.m = 1;
    for (let i = 1; i < segs.length; i++) {
      const seg = segs[i];
      if (!isDynamic(seg)) {
        cur.c = cur.c || {};
        cur = cur.c[seg] = cur.c[seg] || node();
        continue;
      }
      const head = segs.slice(0, i + 1).join(':');
      if (enums.has(head)) {
        usedHeads.add(head);
        cur = cur.w = cur.w || node();
      } else {
        cur.x = true;
        break;
      }
    }
  }
  const vocab = constructors.vocab || new Map();
  for (const [name, rootNode] of Object.entries(root.c)) {
    if (JSON.stringify(rootNode).includes('"w"') && vocab.has(name)) rootNode.v = vocab.get(name);
  }
  const walkNodes = (n, trail) => {
    if (n.w && n.x) conflicts.push(trail.join(':'));
    for (const [k, v] of Object.entries(n.c || {})) walkNodes(v, [...trail, k]);
    if (n.w) walkNodes(n.w, [...trail, '*']);
  };
  walkNodes(root, []);
  const staleHeads = [...enums].filter((h) => !usedHeads.has(h));
  return { table: root, conflicts, staleHeads };
}

function render(table) {
  return JSON.stringify(table, (k, v) => (v && typeof v === 'object' && !Array.isArray(v)
    ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v)) + '\n';
}

function generate() {
  const { table, conflicts, staleHeads } = buildTable(extractConstructors());
  return { text: render(table), conflicts, staleHeads };
}

if (require.main === module) {
  const { text, conflicts, staleHeads } = generate();
  if (conflicts.length || staleHeads.length) {
    console.error(`rule-class table: enum/customer conflicts at [${conflicts}], stale enum heads [${staleHeads}]`);
    process.exit(1);
  }
  if (process.argv.includes('--write')) {
    fs.writeFileSync(TABLE_PATH, text);
    console.log(`wrote ${path.relative(ROOT, TABLE_PATH)} (${text.length} bytes)`);
  } else {
    const same = fs.existsSync(TABLE_PATH) && fs.readFileSync(TABLE_PATH, 'utf8') === text;
    console.log(same ? 'rule-class table is current' : 'rule-class table is STALE: run with --write');
    process.exit(same ? 0 : 1);
  }
}

module.exports = { ENUM_HEADS, extractConstructors, buildTable, splitSegments, isDynamic, render, TABLE_PATH };
