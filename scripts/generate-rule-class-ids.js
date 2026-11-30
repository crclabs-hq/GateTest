#!/usr/bin/env node
'use strict';
/**
 * Generates src/core/rule-class-ids.json: every rule CLASS id telemetry may
 * carry, plus the names of the built-in modules and suites.
 *
 * A finding's rule identity (src/core/rule-identity.js ruleIdentity) can embed
 * the scanned repository: `dependencies:wildcard:bundler:solid_queue` names a
 * dependency. Telemetry uploads and /noise publishes the class only
 * (`dependencies:wildcard:bundler`): the longest prefix that is in this list
 * (classRuleId in rule-identity.js).
 *
 * The list is read off our own source: every string or template literal under
 * src/ shaped like an id (`module:rule:${expr}:...`) whose root a module emits.
 *   - literal segments are listed, with every prefix;
 *   - the id stops at the first `${...}` segment, because that value may be a
 *     path, a package, a host or a variable name. The exception is a head in
 *     ENUM_HEADS, which is expanded to the string literals OUR source assigns
 *     to it. A value that is not spelled in our source can never be listed, so
 *     a wrong ENUM_HEADS entry lists nothing of the customer's.
 * A new constructor therefore cannot leak by being added.
 * tests/rule-class-id.test.js regenerates the list and compares.
 *
 * Usage: node scripts/generate-rule-class-ids.js [--write|--check]
 */

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const LIST_PATH = path.join(SRC, 'core', 'rule-class-ids.json');

// Head -> the names our source assigns its values to: `id: 'x'`, `type = 'x'`,
// `const TAGS = ['x', 'y']`. Looked up in the files that spell the head's
// root and in the files those require. `=x` is a value, not a name.
const ENUM_HEADS = Object.freeze({
  'ai-guardrails:${r.verdict}': ['verdict'],
  'bash-safety:${rule.code}': ['code'],
  'ci-security:${f.rule}': ['rule'],
  'compat:css:${feature}': ['feature'],
  'compat:css:vendor-only:${feature}': ['feature'],
  'compat:js:${api}': ['api'],
  'cookie-sec:${f.id}': ['id'],
  'cookie-sec:${rule.id}': ['id'],
  'crawl:error:${type}': ['type'],
  'dependencies:deprecated:${ecosystem}': ['ecosystem'],
  'dependencies:non-registry:${ecosystem}': ['ecosystem'],
  'dependencies:typosquat:${ecosystem}': ['ecosystem'],
  'dependencies:wildcard:${ecosystem}': ['ecosystem'],
  'estate:${o.verdict}': ['verdict'],
  'estate:${t.rule}': ['rule'],
  'fake-fix:${engine}': ['=ai', '=pattern'],
  'fake-fix:${engine}:${f.ruleId}': ['id', 'ruleId', 'TEST_INTEGRITY_RULE_IDS'],
  'fake-fix:pattern:${id}': ['TEST_INTEGRITY_RULE_IDS'],
  'forensicStub:${h.rule}': ['rule'],
  'noSlop:${h.rule}': ['rule'],
  'redos:${legacy}': ['shape'],
  'redos:${shape}': ['shape'],
  'resource-leak:${f.rule}': ['add'],
  'resource-leak:${pattern.kind}': ['kind'],
  'security:${f.rule}': ['rule'],
  'security:${pattern.name}': ['name'],
  'security:${spec.id}': ['id'],
  'seo:${tag}': ['ogTags', 'twitterTags'],
  'sql:${f.id}': ['id'],
  'sql:${rule}': ['rule'],
  'terraform:${h.id}': ['hit'],
  'tls-security:${hit.id}': ['id'],
  'tls-security:${rule.id}': ['id'],
  'web-headers:${f.id}': ['id'],
  'wp-malware:${pattern.name}': ['name'],
});

const STATIC_OK = /^[A-Za-z0-9_.@*-]*$/;
const ROOT_OK = /^[A-Za-z][A-Za-z0-9-]{1,39}$/;
const TOKEN = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
// An enum value: a kebab rule token, two of them (`og:title`), or a JS API (`Object.hasOwn`).
// Never an UPPER_SNAKE name, a file name or a bare camelCase key.
const VALUE_OK = /^(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?::[a-z0-9-]+)?|[A-Z][a-z]+\.[a-z][A-Za-z]+|structuredClone)$/;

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

/** Files a source file requires by relative path, `depth` hops deep. */
function requiresOf(file, read, depth = 2, out = new Set()) {
  if (depth === 0) return out;
  for (const m of read(file).matchAll(/require\(\s*['"](\.[^'"]+)['"]\s*\)/g)) {
    const base = path.resolve(path.dirname(file), m[1]);
    const hit = [base, `${base}.js`, path.join(base, 'index.js')].find((f) => /\.js$/.test(f) && fs.existsSync(f) && fs.statSync(f).isFile());
    if (hit && path.basename(hit) !== 'base-module.js' && !out.has(hit)) { out.add(hit); requiresOf(hit, read, depth - 1, out); }
  }
  return out;
}

/** The string literals a source text assigns to `name` (scalar, ternary or array) or passes first to it. */
function literalsAssignedTo(name, text) {
  const out = new Set();
  const re = new RegExp(`\\b${name}['"]?\\s*(?::|=(?![=>])|\\()\\s*((?:Object\\.freeze\\(\\s*)?\\[[^\\]]*\\]|[^,;\\n}]*)`, 'g');
  for (const m of text.matchAll(re)) {
    for (const q of m[1].matchAll(/'([^'\\\n]*)'|"([^"\\\n]*)"|`([^`$\\\n]*)/g)) {
      const v = (q[1] ?? q[2] ?? q[3]).replace(/:$/, '');
      if (VALUE_OK.test(v)) out.add(v);
    }
  }
  return out;
}

/** Every id constructor under src/ (segment lists) whose root a module emits, with the files that spell it. */
function extractConstructors(srcDir = SRC) {
  // Files whose id literals are emitted checks: the modules, the per-language rule
  // tables, and the two core files that name rules the registry keys on.
  const emitters = ['modules', 'core/language-rules'].map((d) => path.join(srcDir, d) + path.sep);
  const emitterFiles = ['core/confidence.js', 'core/rule-identity.js'].map((f) => path.join(srcDir, f));
  const seen = new Map();
  const add = (segs, file, emitted) => {
    const key = segs.join(':');
    const entry = seen.get(key) || { segs, files: new Set(), emitted: false };
    if (file) entry.files.add(file);
    entry.emitted = entry.emitted || emitted;
    seen.set(key, entry);
  };
  for (const f of walk(srcDir)) {
    const text = fs.readFileSync(f, 'utf8');
    const emitted = emitterFiles.includes(f) || emitters.some((d) => f.startsWith(d));
    for (const segs of constructorsOf(text)) add(segs, f, emitted);
    if (emitted) for (const name of singleSegmentIds(text)) add([name], f, true);
  }
  for (const segs of ownConstants()) add(segs, null, true);
  const all = [...seen.values()];
  const roots = new Set(all.filter((e) => e.emitted && !isDynamic(e.segs[0])).map((e) => e.segs[0]));
  return all.filter((e) => roots.has(e.segs[0]));
}

/** head -> the values our source spells for it; a head nothing emits is returned in `stale`. */
function enumValues(constructors, enumHeads = ENUM_HEADS) {
  const texts = new Map();
  const read = (f) => { if (!texts.has(f)) texts.set(f, fs.readFileSync(f, 'utf8')); return texts.get(f); };
  const values = new Map();
  const stale = [];
  for (const [head, names] of Object.entries(enumHeads)) {
    const files = new Set();
    for (const { segs, files: own } of constructors) {
      if (segs[0] !== head.split(':')[0]) continue;
      for (const f of own) { files.add(f); for (const r of requiresOf(f, read)) files.add(r); }
    }
    const found = new Set();
    for (const f of files) for (const n of names) for (const v of literalsAssignedTo(n, read(f))) found.add(v);
    for (const n of names) if (n.startsWith('=')) found.add(n.slice(1));
    if (found.size === 0) stale.push(head);
    values.set(head, [...found]);
  }
  return { values, stale };
}

function buildIds(constructors, values) {
  const ids = new Set();
  const walkSegs = (segs, i, prefix) => {
    if (i === segs.length) return;
    const seg = segs[i];
    const options = !isDynamic(seg) ? [seg] : values.get(segs.slice(0, i + 1).join(':')) || [];
    for (const o of options) {
      const id = prefix ? `${prefix}:${o}` : o;
      ids.add(id);
      walkSegs(segs, i + 1, id);
    }
  };
  for (const { segs } of constructors) if (!isDynamic(segs[0])) walkSegs(segs, 0, '');
  return [...ids].sort();
}

function generate(enumHeads = ENUM_HEADS) {
  const constructors = extractConstructors();
  const { values, stale } = enumValues(constructors, enumHeads);
  const { BUILT_IN_MODULES } = require('../src/core/registry');
  const { DEFAULT_CONFIG } = require('../src/core/config');
  // 'smart' is computed (config.js suiteNames); 'module' is what the CLI and MCP record for a --module run.
  const suites = [...Object.keys(DEFAULT_CONFIG.suites), 'module', 'smart'].sort();
  const data = { modules: Object.keys(BUILT_IN_MODULES).sort(), suites, ids: buildIds(constructors, values) };
  // One entry per line: two branches that each add a rule merge without a conflict.
  return { text: `${JSON.stringify(data, null, 1)}\n`, data, stale, constructors };
}

if (require.main === module) {
  const { text, data, stale } = generate();
  if (stale.length) {
    console.error(`rule class ids: ENUM_HEADS entries nothing emits or spells: ${stale.join(', ')}`);
    process.exit(1);
  }
  if (process.argv.includes('--write')) {
    fs.writeFileSync(LIST_PATH, text);
    console.log(`wrote ${path.relative(ROOT, LIST_PATH)}: ${data.ids.length} class ids, ${data.modules.length} modules`);
  } else {
    const same = fs.existsSync(LIST_PATH) && fs.readFileSync(LIST_PATH, 'utf8') === text;
    console.log(same ? 'rule class ids are current' : 'rule class ids are STALE: run with --write');
    process.exit(same ? 0 : 1);
  }
}

module.exports = { ENUM_HEADS, generate, buildIds, isDynamic, LIST_PATH };
