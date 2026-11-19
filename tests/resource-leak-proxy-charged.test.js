'use strict';

// The proxy-stream rules (src/modules/resource-leak-proxy-*.js) must cost at most the budget on any input
// and never come back checked after super-linear work. Reviews of 9391bebb, 1416a774 and c6daa6da each
// found a new uncharged scan, so the guarantee is held in three ways, one test file each (split 2026-11-19:
// as one file it took 62 s alone on a loaded host, over the 60 s file timeout):
//   1. tests/resource-leak-proxy-charged.test.js: a source rule. No proxy module calls a text method
//      (test, exec, slice, indexOf, ...) on non-constant text except through
//      resource-leak-proxy-budget.js, which charges what it reads;
//   2. tests/resource-leak-proxy-bounded.test.js: a growth test for every shape a review measured;
//   3. tests/resource-leak-proxy-1mb.test.js: a backstop. Every review shape at about 1 MB takes under
//      2 s of CPU, and when it comes back checked its time grows no faster than ~linearly from 1/8 of
//      that size; plus long names, the key watch and colliding names.
// This file: part 1, the source rule.

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const acorn = require('acorn');

const MODULES = path.join(__dirname, '../src/modules');
const TEXT_METHODS = new Set(['test', 'exec', 'match', 'matchAll', 'search', 'replace', 'replaceAll', 'indexOf', 'lastIndexOf',
  'includes', 'slice', 'split', 'startsWith', 'endsWith', 'trim', 'trimStart', 'trimEnd', 'trimLeft', 'trimRight', 'substring', 'substr',
  'toLowerCase', 'toUpperCase', 'toLocaleLowerCase', 'toLocaleUpperCase', 'charCodeAt', 'codePointAt', 'charAt', 'normalize',
  'padStart', 'padEnd', 'repeat', 'concat', 'localeCompare', 'join']);
const INDIRECT = new Set(['call', 'apply', 'bind']);
const KEYED = new Set(['get', 'has', 'set', 'add', 'delete']);
// Calls that read or build text from their argument wholesale.
const WHOLESALE = { Array: ['from'], JSON: ['stringify', 'parse'], Object: ['keys', 'values', 'entries', 'fromEntries', 'assign'] };
const PROTOTYPES = new Set(['String', 'RegExp', 'Array', 'Object', 'Function']);
// Globals that encode, decode or convert text wholesale (review of b0e46feb, N4).
const TEXT_GLOBALS = new Set(['encodeURIComponent', 'decodeURIComponent', 'encodeURI', 'decodeURI', 'escape', 'unescape', 'atob', 'btoa']);
const TEXT_OBJECTS = new Set(['Intl', 'Buffer', 'TextEncoder', 'TextDecoder']);

/** A module constant: an UPPER_CASE identifier, bound once at load. */
const isConst = (n) => n.type === 'Identifier' && /^[A-Z][A-Z0-9_]*$/.test(n.name);
/** Text that cannot grow with the input: a literal, a literal array, one character (`s[i]`), or `s[i] || ''`. */
function constantText(n) {
  if (!n) return true;
  if (n.type === 'Literal' || isConst(n)) return true;
  if (n.type === 'TemplateLiteral') return n.expressions.every(isConst);
  if (n.type === 'ArrayExpression') return n.elements.every((e) => e && e.type === 'Literal');
  if (n.type === 'MemberExpression') return n.computed && n.property.type !== 'Literal';
  if (n.type === 'LogicalExpression') return constantText(n.left) && constantText(n.right);
  return false;
}
const isConcat = (n) => n && n.type === 'BinaryExpression' && n.operator === '+';
const isTemplate = (n) => n && n.type === 'TemplateLiteral' && !n.expressions.every(isConst);
// `a + b` with no number literal on either side may build text (`i + 1` is an offset); a call that returns text.
const isNum = (n) => n.type === 'Literal' && typeof n.value === 'number';
const isTextConcat = (n) => isConcat(n) && !isNum(n.left) && !isNum(n.right);
const isTextCall = (n) => n.type === 'CallExpression' && n.callee.type === 'MemberExpression'
  && (TEXT_METHODS.has(propName(n.callee)) || ['lower', 'stringMethod', 'builtin'].includes(propName(n.callee)));
const propName = (m) => (!m.computed && m.property.type === 'Identifier' ? m.property.name : null);

/**
 * Every way a proxy module could read, build or hash text of the input outside resource-leak-proxy-budget.js
 * (bound to `helper`): a text method called directly, aliased (`const t = s.slice`), destructured, called
 * through `.call`/`.apply`/`.bind` or a computed member (`s['indexOf']`, `re[Symbol.replace]`), a builtin
 * prototype or `Symbol.*`, a spread, a for...of/in loop, Array.from/JSON/Object.keys-style wholesale reads,
 * a template literal built from non-constant values, a template or `+` concatenation used as a Map/Set
 * key, a computed key built from text (`o[a + b]`, `o[f(x)]`), Intl/Buffer/TextEncoder/TextDecoder and the URI and
 * base64 globals, a pattern compiled from a value (`new RegExp(x)`; a template, whose parts the caller
 * escapes and charges, is allowed), or a default `.sort()` (it compares as strings). Hand-written character loops (`s[i]`) are left to review: each charges its own steps.
 */
function uncharged(src, helper) {
  const out = [];
  const flag = (n, why) => out.push(`${n.loc.start.line}: ${why}: ${src.slice(n.start, n.end).slice(0, 80)}`);
  const walk = (n, parent, inFn) => {
    if (!n || typeof n.type !== 'string') return;
    const fn = inFn || /Function/.test(n.type);
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression') {
      const m = n.callee;
      const name = propName(m);
      const viaHelper = m.object.type === 'Identifier' && m.object.name === helper;
      if (m.computed) flag(n, 'computed method call');
      else if (INDIRECT.has(name)) flag(n, `.${name}`);
      else if (TEXT_METHODS.has(name) && !viaHelper) {
        const text = name === 'test' || name === 'exec' ? n.arguments[0] : m.object;
        if (!constantText(text)) flag(n, 'text method');
      } else if (KEYED.has(name) && (isTemplate(n.arguments[0]) || isConcat(n.arguments[0]))) flag(n, 'built key');
      const whole = m.object.type === 'Identifier' && WHOLESALE[m.object.name];
      if (fn && whole && whole.includes(name) && !n.arguments.every(constantText)) flag(n, 'wholesale read');
    }
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && n.callee.name === 'String' && fn) flag(n, 'String()');
    if (n.type === 'CallExpression' && n.callee.type === 'Identifier' && TEXT_GLOBALS.has(n.callee.name)) flag(n, 'text global');
    if (n.type === 'Identifier' && TEXT_OBJECTS.has(n.name)) flag(n, 'text object');
    if (n.type === 'CallExpression' && n.callee.type === 'MemberExpression' && propName(n.callee) === 'sort' && !n.arguments.length) flag(n, 'default sort');
    if (fn && n.type === 'NewExpression' && n.callee.name === 'RegExp' && n.arguments.length
      && !['Literal', 'TemplateLiteral'].includes(n.arguments[0].type)) flag(n, 'pattern from a value');
    if (n.type === 'MemberExpression' && n.computed && (isTextConcat(n.property) || isTemplate(n.property) || isTextCall(n.property))) flag(n, 'computed key from text');
    if (n.type === 'NewExpression' && n.callee.type === 'Identifier' && /^(?:Set|Map)$/.test(n.callee.name) && n.arguments.length
      && n.arguments[0].type !== 'ArrayExpression') flag(n, `new ${n.callee.name} from an iterable`);
    if (n.type === 'MemberExpression' && !n.computed) {
      const name = propName(n);
      const isCallee = parent && parent.type === 'CallExpression' && parent.callee === n;
      if ((TEXT_METHODS.has(name) || INDIRECT.has(name)) && !isCallee && !(n.object.type === 'Identifier' && n.object.name === helper)) flag(n, 'method alias');
      if (n.object.type === 'Identifier' && n.object.name === 'Symbol') flag(n, 'Symbol member');
      if (name === 'prototype' && n.object.type === 'Identifier' && PROTOTYPES.has(n.object.name)) flag(n, 'builtin prototype');
    }
    if (n.type === 'Property' && parent && parent.type === 'ObjectPattern' && !n.computed && n.key.type === 'Identifier'
      && (TEXT_METHODS.has(n.key.name) || INDIRECT.has(n.key.name))) flag(n, 'destructured method');
    if (n.type === 'SpreadElement') flag(n, 'spread');
    if (n.type === 'ForOfStatement' || n.type === 'ForInStatement') flag(n, 'for...of/in');
    if (fn && isTemplate(n) && !(parent && parent.type === 'NewExpression' && parent.callee.name === 'RegExp')) flag(n, 'template');
    for (const [k, v] of Object.entries(n)) {
      if (k === 'type' || k === 'loc') continue;
      if (Array.isArray(v)) v.forEach((c) => walk(c, n, fn));
      else if (v && typeof v.type === 'string') walk(v, n, fn);
    }
  };
  walk(acorn.parse(src, { ecmaVersion: 'latest', locations: true }), null, false);
  return out;
}

describe('proxy-stream rules: every text scan is charged', () => {
  const files = fs.readdirSync(MODULES).filter((f) => /^resource-leak-proxy-.+\.js$/.test(f) && f !== 'resource-leak-proxy-budget.js');
  it('the proxy modules are all here', () => {
    assert.deepStrictEqual(files.sort(), ['resource-leak-proxy-forward.js', 'resource-leak-proxy-guard.js', 'resource-leak-proxy-index.js',
      'resource-leak-proxy-spans.js', 'resource-leak-proxy-stream.js']);
  });
  for (const f of files) {
    it(`${f} scans text only through resource-leak-proxy-budget.js`, () => {
      const src = fs.readFileSync(path.join(MODULES, f), 'utf8');
      const bound = /const (\w+) = require\('\.\/resource-leak-proxy-budget'\);/.exec(src);
      assert.ok(bound, `${f} does not import the budget helper`);
      assert.deepStrictEqual(uncharged(src, bound[1]), []);
    });
  }
  // Review of 892b13f1 (B2): each shape below slipped past the rule's first version. Each fixture must be flagged.
  const BYPASS = {
    alias: 'const t = s.slice; t.call(s, 1);',
    protoCall: 'String.prototype.slice.call(s, 1);',
    computed: "s['indexOf']('x');",
    spread: 'const cs = [...s];',
    forOf: 'for (const c of s) n += 1;',
    arrayFrom: 'Array.from(s);',
    destructured: 'const { split } = String.prototype; split.call(s, ",");',
    symbolReplace: "re[Symbol.replace](s, '');",
    symbolMatch: 're[Symbol.match](s);',
    templateKey: 'm.get(`${s}`);',
    templateText: 'const k = `${kind}:${s}`;',
    stringify: 'JSON.stringify(s);',
    charCodeLoop: 'for (let i = 0; i < s.length; i += 1) h += s.charCodeAt(i);',
    lower: 's.toLowerCase();',
    concatKey: 'm.has(tag + o);',
    applyMethod: 'String.prototype[fn.method].apply(fn.self, args);',
    setFromText: 'const chars = new Set(s);',
    intl: 'new Intl.Collator().compare(s, kind);',
    uri: 'encodeURIComponent(s);',
    bufferFrom: 'Buffer.from(s);',
    textEncoder: 'new TextEncoder().encode(s);',
    regexpFromValue: 'new RegExp(s);',
    defaultSort: 'args.sort();',
    computedKey: 'o[tag + s];',
    computedCallKey: 'o[B.slice(n, s, 0, 9)];',
  };
  for (const [shape, body] of Object.entries(BYPASS)) {
    it(`the rule flags ${shape}`, () => {
      const src = `const B = require('./resource-leak-proxy-budget');\nfunction f(s, m, re, fn, args, kind, tag, o, n, h) {\n  ${body}\n}\n`;
      assert.ok(uncharged(src, 'B').length >= 1, `${shape} was not flagged: ${body}`);
    });
  }
  it('CONTROL: charged forms, ids as keys and constant patterns are not flagged', () => {
    const src = "const B = require('./resource-leak-proxy-budget');\nconst ID = 'x';\nconst RE = new RegExp(`a${ID}`);\n"
      + 'function f(b, s, m, id, list) {\n  B.slice(b, s, 0, 1); B.lower(b, s); m.get(B.key(b, id, 3));\n  for (let i = 0; i < list.length; i += 1) m.set(list[i].at, s[i]);\n  return new RegExp(`\\\\b${B.replace(b, s, /\\$/g, "\\\\$")}`);\n}\n';
    assert.deepStrictEqual(uncharged(src, 'B'), []);
  });
  it('CONTROL: the rule sees a direct scan', () => {
    const src = "const B = require('./resource-leak-proxy-budget');\nfunction f(own, i) { /x/.test(own[i]); B.slice(b, own, 0, 1); return own.slice(i).indexOf('y') + /z/.exec(own); }\n";
    assert.deepStrictEqual(uncharged(src, 'B').length, 3);
  });
});
