#!/usr/bin/env node
'use strict';
/**
 * Generates src/core/rule-class-ids.json: every rule CLASS id telemetry may
 * carry, plus the names of the built-in modules and suites. `whole` is the ids that are a root or
 * a prefix of other ids AND a rule of their own, emitted exactly so (`isPooledClass` reads it).
 *
 * `classRuleId` (src/core/rule-identity.js) reduces an identity to its longest
 * prefix in this list, so `dependencies:wildcard:bundler:solid_queue` is sent
 * as `dependencies:wildcard:bundler`.
 *
 * The list is read off our own source: every string or template literal under
 * src/ shaped like an id (`module:rule:${expr}:...`) whose root a module emits.
 * literal segments are listed with every prefix, and the id stops at the first `${...}` segment.
 * A head in ENUM_HEADS is expanded to the string literals OUR source gives it: a value our source
 * does not spell is never listed, so neither a new constructor nor a wrong entry can leak.
 * tests/rule-class-id.test.js regenerates the list and compares.
 *
 * Usage: node scripts/generate-rule-class-ids.js [--write|--check]
 */

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const acorn = require('acorn');
const { BUILT_IN_MODULES } = require('../src/core/registry');
const { DEFAULT_CONFIG } = require('../src/core/config');

const ROOT = path.join(__dirname, '..');
const SRC = path.join(ROOT, 'src');
const LIST_PATH = path.join(SRC, 'core', 'rule-class-ids.json');

// Heads whose dynamic segment is a value our source spells, keyed by the names it gives those values
// to (`id: 'x'`, `const TAGS = ['x']`, `hit('x')`), in the files that spell the head's root and the
// files those require. `=x` is a value, not a name.
const HEADS_BY_NAMES = {
  '=ai,=pattern': ['fake-fix:${engine}'],
  '=ambiguous,=bypassed,=error': ['ai-guardrails:${r.verdict}'],
  add: ['resource-leak:${f.rule}'],
  api: ['compat:js:${api}'],
  code: ['bash-safety:${rule.code}'],
  ecosystem: ['deprecated', 'non-registry', 'typosquat', 'wildcard'].map((k) => `dependencies:${k}:\${ecosystem}`),
  feature: ['compat:css:${feature}', 'compat:css:vendor-only:${feature}'],
  hit: ['terraform:${h.id}'],
  id: ['cookie-sec:${f.id}', 'cookie-sec:${rule.id}', 'security:${spec.id}', 'sql:${f.id}', 'tls-security:${hit.id}',
    'terraform:open-port:${id}', 'tls-security:${rule.id}', 'web-headers:${f.id}'],
  '=ai:error,=ai:info,=ai:warning,id,ruleId,TEST_INTEGRITY_RULE_IDS': ['fake-fix:${engine}:${f.ruleId}'],
  kind: ['dependencies:lockfile-drift:${f.kind}', 'resource-leak:${pattern.kind}'],
  name: ['security:${pattern.name}', 'security:header:${req.name}', 'wp-malware:${pattern.name}'],
  'ogTags,twitterTags': ['seo:${tag}'],
  rule: ['ci-security:${f.rule}', 'estate:${t.rule}', 'forensicStub:${h.rule}', 'noSlop:${h.rule}', 'security:${f.rule}', 'sql:${rule}'],
  shape: ['redos:${legacy}', 'redos:${shape}'],
  TEST_INTEGRITY_RULE_IDS: ['fake-fix:pattern:${id}'],
  type: ['crawl:error:${type}'],
  verdict: ['estate:${o.verdict}'],
};
const ENUM_HEADS = Object.fromEntries(Object.entries(HEADS_BY_NAMES).flatMap(([names, heads]) => heads.map((h) => [h, names.split(',')])));

const STATIC_OK = /^[A-Za-z0-9_.@*-]*$/;
const ROOT_OK = /^[A-Za-z][A-Za-z0-9-]{1,39}$/;
// An enum value: a kebab rule token, two of them (`og:title`), or a JS API (`Object.hasOwn`).
const VALUE_OK = /^(?:[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?::[a-z0-9-]+)?|[A-Z][A-Za-z]+\.[a-z][A-Za-z]+|structuredClone)$/;

const isDynamic = (seg) => seg.includes('${');
const isNode = (n) => n && typeof n.type === 'string';

/** Git-tracked sources only: a stray file in the tree (a test's, an editor's) never enters the list. */
function trackedSources(dir) {
  const names = execFileSync('git', ['ls-files', '-z'], { cwd: dir, encoding: 'utf8' }).split('\0');
  return names.filter((f) => /\.(js|cjs|mjs)$/.test(f)).map((f) => path.join(dir, f)).filter((f) => fs.existsSync(f)).sort();
}

function visit(node, fn) {
  fn(node);
  for (const v of Object.values(node).flat()) if (isNode(v)) visit(v, fn);
}

/** The segments of a string or template literal; a segment holding an expression keeps it as `${source}`. */
function segmentsOf(node, text) {
  if (node.type === 'Literal') return typeof node.value === 'string' ? node.value.split(':') : null;
  if (node.type !== 'TemplateLiteral') return null;
  const segs = [''];
  node.quasis.forEach((q, i) => {
    q.value.cooked.split(':').forEach((part, k) => { if (k) segs.push(''); segs[segs.length - 1] += part; });
    if (node.expressions[i]) segs[segs.length - 1] += `\${${text.slice(node.expressions[i].start, node.expressions[i].end)}}`;
  });
  return segs;
}

/** The strings a value can be: a literal, the literal head of a template, a ternary or `||` of them, an array. */
function stringsIn(node) {
  if (!node) return [];
  if (node.type === 'Literal') return [node.value];
  if (node.type === 'TemplateLiteral') return [node.quasis[0].value.cooked.replace(/:$/, '')];
  if (node.type === 'ArrayExpression') return node.elements.flatMap(stringsIn);
  if (/^(?:Conditional|Logical)Expression$/.test(node.type)) return [node.consequent, node.alternate, node.left, node.right].flatMap(stringsIn);
  if (node.type === 'CallExpression' && node.callee.property && node.callee.property.name === 'freeze') return node.arguments.flatMap(stringsIn);
  return [];
}

/** One source file: the id-shaped literals, the names its strings are given to, the files it requires. */
function readSource(file) {
  const text = fs.readFileSync(file, 'utf8');
  const ast = acorn.parse(text, { ecmaVersion: 'latest', sourceType: file.endsWith('.mjs') ? 'module' : 'commonjs' });
  const out = { ids: [], named: new Map(), requires: [] };
  const name = (key, value) => {
    const k = key && (key.name || key.value || (key.property && key.property.name));
    if (k) for (const v of stringsIn(value)) if (typeof v === 'string' && VALUE_OK.test(v)) out.named.set(k, (out.named.get(k) || new Set()).add(v));
  };
  visit(ast, (n) => {
    const segs = segmentsOf(n, text);
    if (segs && segs.length > 1 && segs.join(':').length <= 200 && ROOT_OK.test(segs[0])
      && segs.every((s) => s !== '' && STATIC_OK.test(s.replace(/\$\{[^}]*\}/g, '')))) out.ids.push(segs);
    if (n.type === 'Property') name(n.key, n.value);
    if (n.type === 'VariableDeclarator') name(n.id, n.init);
    if (n.type === 'AssignmentExpression') name(n.left, n.right);
    if (n.type !== 'CallExpression') return;
    const [arg] = n.arguments;
    name(n.callee, arg);
    if (!arg || typeof arg.value !== 'string') return;
    // `addCheck('api-routes-no-cache', ...)`: a one-segment id.
    if (n.callee.property && n.callee.property.name === 'addCheck' && ROOT_OK.test(arg.value)) out.ids.push([arg.value]);
    if (n.callee.name === 'require' && arg.value.startsWith('.')) out.requires.push(path.resolve(path.dirname(file), arg.value.replace(/\.js$/, '') + '.js'));
  });
  return out;
}

/** Ids built from OUR constants: `<language>:<pattern>` (universal-checker.js), `<module>:not-checked` (base-module.js). */
function ownConstants() {
  const { LANGUAGE_SPECS } = require('../src/core/universal-checker');
  const langs = Object.entries(LANGUAGE_SPECS).flatMap(([lang, spec]) => [[lang, 'summary'], ...spec.patterns.map((p) => [lang, p.name])]);
  return [...langs, ...Object.keys(BUILT_IN_MODULES).map((m) => [m, 'not-checked'])];
}

/** Every id constructor under src/ whose root a module emits, with the files that spell it. */
function extractConstructors(sources) {
  const emits = (f) => /^(?:modules|core\/language-rules)\/|^core\/(?:confidence|rule-identity)\.js$/.test(path.relative(SRC, f).split(path.sep).join('/'));
  const seen = new Map();
  const roots = new Set();
  const add = (segs, file, emitted) => {
    const entry = seen.get(segs.join(':')) || { segs, files: new Set() };
    if (file) entry.files.add(file);
    if (emitted && !isDynamic(segs[0])) roots.add(segs[0]);
    seen.set(segs.join(':'), entry);
  };
  for (const [f, src] of sources) for (const segs of src.ids) if (segs.length > 1 || emits(f)) add(segs, f, emits(f));
  for (const segs of ownConstants()) add(segs, null, true);
  return [...seen.values()].filter((e) => roots.has(e.segs[0]));
}

// Shared module/parser infrastructure never defines rule-id enums; walking into AST adapters
// would harvest syntax tokens (`const`/`let`/`var`/`constructor`/`get`/`set`/`default`) as rule IDs.
const ENUM_SKIP_FILES = new Set(['base-module.js', 'ts-estree-adapter.js', 'typescript-parser.js', 'parse-index.js', 'parse-index-facts.js']);

/** head -> the values our source spells for it; a head nothing emits or spells is in `stale`. */
function enumValues(constructors, sources, enumHeads) {
  const values = new Map();
  for (const [head, names] of Object.entries(enumHeads)) {
    const root = head.split(':')[0];
    let files = new Set(constructors.filter((c) => c.segs[0] === root).flatMap((c) => [...c.files]));
    for (let hop = 0; hop < 2; hop++) {
      files = new Set([...files, ...[...files].flatMap((f) => sources.get(f).requires)]
        .filter((f) => sources.has(f) && !ENUM_SKIP_FILES.has(path.basename(f))));
    }
    values.set(head, [...new Set(names.flatMap((n) => (n.startsWith('=') ? [n.slice(1)] : [...files].flatMap((f) => [...(sources.get(f).named.get(n) || [])]))))]);
  }
  return { values, stale: [...values].filter(([head, v]) => !v.length || !constructors.some((c) => `${c.segs.join(':')}:`.startsWith(`${head}:`))).map(([head]) => head) };
}

function buildIds(constructors, values) {
  const ids = new Set();
  for (const { segs } of constructors) {
    let prefixes = [''];
    segs.forEach((seg, i) => {
      const options = isDynamic(seg) ? values.get(segs.slice(0, i + 1).join(':')) || [] : [seg];
      prefixes = prefixes.flatMap((p) => options.map((o) => (p ? `${p}:${o}` : o)));
      prefixes.forEach((p) => ids.add(p));
    });
  }
  return [...ids].sort();
}

/** Where a constructor's id ends: its last segment, or a next one no head lists that is all `${...}` (a location, a customer's name). */
function endsOf({ segs }, values) {
  let ends = [''];
  for (const [i, seg] of segs.entries()) {
    const listed = isDynamic(seg) ? values.get(segs.slice(0, i + 1).join(':')) : [seg];
    if (!listed) return /^\$\{[^}]*\}$/.test(seg) ? ends : [];
    // `ai` beside `ai:error` is the head of a template, not a value.
    ends = ends.flatMap((p) => listed.filter((o) => !listed.some((v) => v.startsWith(`${o}:`))).map((o) => (p ? `${p}:${o}` : o)));
  }
  return ends;
}

/** The parents our source emits as a rule of their own; a root must be emitted exactly, with no `root:${...}` to pool into it. */
function wholeIds(constructors, values) {
  const parents = new Set(buildIds(constructors, values).map((id) => id.slice(0, id.lastIndexOf(':'))));
  const pooledRoots = new Set(constructors.filter(({ segs }) => segs.length > 1 && isDynamic(segs[1])).map(({ segs }) => segs[0]));
  const roots = constructors.filter(({ segs }) => segs.length === 1 && !pooledRoots.has(segs[0])).map(({ segs }) => segs[0]);
  const rules = constructors.flatMap((c) => endsOf(c, values)).filter((id) => id.includes(':') && parents.has(id));
  return [...new Set([...roots, ...rules])].sort();
}

function generate(enumHeads = ENUM_HEADS) {
  const sources = new Map(trackedSources(SRC).map((f) => [f, readSource(f)]));
  const constructors = extractConstructors(sources);
  const { values, stale } = enumValues(constructors, sources, enumHeads);
  // 'smart' is computed (config.js suiteNames); 'module' is what the CLI and MCP record for a --module run.
  const suites = [...Object.keys(DEFAULT_CONFIG.suites), 'module', 'smart'].sort();
  const data = { modules: Object.keys(BUILT_IN_MODULES).sort(), suites, whole: wholeIds(constructors, values), ids: buildIds(constructors, values) };
  // One line per first letter: a rule change touches one line.
  const rows = [...new Set(data.ids.map((id) => id[0]))].map((c) => data.ids.filter((id) => id[0] === c)).map((ids) => `  ${JSON.stringify(ids).slice(1, -1)}`).join(',\n');
  const text = `{\n"modules": ${JSON.stringify(data.modules)},\n"suites": ${JSON.stringify(suites)},\n"whole": ${JSON.stringify(data.whole)},\n"ids": [\n${rows}\n]}\n`;
  return { text, data, stale, constructors };
}

if (require.main === module) {
  const { text, data, stale } = generate();
  if (stale.length) throw new Error(`ENUM_HEADS entries nothing emits or spells: ${stale.join(', ')}`);
  if (process.argv.includes('--write')) {
    fs.writeFileSync(LIST_PATH, text);
    console.log(`wrote ${path.relative(ROOT, LIST_PATH)}: ${data.ids.length} class ids, ${data.modules.length} modules`);
  } else {
    const same = fs.readFileSync(LIST_PATH, 'utf8') === text;
    console.log(same ? 'rule class ids are current' : 'rule class ids are STALE: run with --write');
    process.exit(same ? 0 : 1);
  }
}

module.exports = { ENUM_HEADS, ENUM_SKIP_FILES, generate, enumValues, buildIds, wholeIds, trackedSources, isDynamic, LIST_PATH };
