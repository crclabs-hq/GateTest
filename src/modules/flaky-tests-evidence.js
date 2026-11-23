'use strict';
/**
 * flaky-tests:evidence-never-asserted — a test collects evidence and never
 * looks at it (issue 21430, item 5).
 *
 * A local binding opened empty (`[]`, `new Set()`, `{}`, `0`, `false`, `""`,
 * `null`) inside a test or describe callback, WRITTEN from a nested function
 * (a stub, hook, mock implementation: `x.push(..)`, `x.add(..)`, `x.set(..)`,
 * `x[k] = ..`, `x++`, `x += ..`, `x = true`) and never READ by anything else
 * in any scope that can see it. The stop path the test appeared to cover was
 * untested; the array only ever grew. "Never read at all" is deliberately
 * narrower than "never asserted": a binding read by anything may be asserted
 * indirectly, so it stays quiet.
 *
 * Structure comes from acorn with real scopes (shadowing, closures). TypeScript goes through the
 * blanker in flaky-tests-evidence-types.js; a file that still does not parse is reported NOT CHECKED,
 * never passed. So is a file over 512 KB or with a line over 10,000 characters (generated or minified).
 *
 * A reset (`x = []`, `n = 0`, `x.length = 0`, `x.clear()`) is neither evidence nor a look at it.
 * Design guarantee: the blanker can erase a real read (`x as typeof calls`, a comparison it took for a
 * generic call). A binding is therefore reported only if the ORIGINAL masked text mentions its name no more
 * often, inside the binding's scope, than the parse did.
 *
 * Not covered, by decision: a declaration with no initialiser, a collector that is an object property, a
 * debugging `console.log(X)` (counts as a read), a same-named key or parameter elsewhere in the block
 * (counts as a mention), and JSX test files (acorn has no JSX; reported not checked).
 */

const { stripStringsAndComments } = require('../core/source-strip');
const { diagnosticText } = require('../core/diagnostic');
const { blankTypes } = require('./flaky-tests-evidence-types');

const MAX_BYTES = 512 * 1024;
const MAX_LINE = 10000;
const MAX_CANDIDATES = 300;
const TS_EXT = /\.(?:ts|tsx|mts|cts)$/i;
const CANDIDATE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^\n]*?)?=\s*(?:\[\s*\]|\{\s*\}|new\s+(?:Array|Set|Map)\b|0\b|false\b|""|''|null\b)/g;
const TESTISH = /\b(?:it|test|describe|suite|context|specify|before|after|beforeEach|afterEach|beforeAll|afterAll)\b/;
const TEST_ROOTS = new Set(['it', 'test', 'describe', 'suite', 'context', 'specify', 'fit', 'xit', 'xtest', 'fdescribe', 'xdescribe', 'before', 'after', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const MUTATORS = new Set(['push', 'add', 'set', 'unshift', 'splice']);
const FN = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

// ------------------------------------------------------------------ analysis
function parse(source) {
  const acorn = require('acorn');
  const opts = { ecmaVersion: 'latest', locations: true, allowHashBang: true, allowReturnOutsideFunction: true, allowAwaitOutsideFunction: true };
  try { return acorn.parse(source, { ...opts, sourceType: 'module' }); } catch (err) {
    try { return acorn.parse(source, { ...opts, sourceType: 'script' }); } catch { throw err; }
  }
}

function isEmptyInit(n) {
  if (!n) return false;
  if (n.type === 'ArrayExpression') return n.elements.length === 0;
  if (n.type === 'ObjectExpression') return n.properties.length === 0;
  if (n.type === 'NewExpression') return n.callee.type === 'Identifier' && ['Array', 'Set', 'Map'].includes(n.callee.name) && n.arguments.length === 0;
  if (n.type === 'Literal') return n.value === 0 || n.value === false || n.value === '' || n.value === null;
  return false;
}
function rootName(callee) {
  let c = callee;
  for (;;) {
    if (c.type === 'MemberExpression') { if (c.object.type === 'Identifier' && c.object.name === 'Deno' && !c.computed) return 'Deno'; c = c.object; } else if (c.type === 'CallExpression') c = c.callee; else break;
  }
  return c.type === 'Identifier' ? c.name : null;
}
function isTestCall(call) {
  const c = call.callee;
  const hasFn = call.arguments.some((a) => FN.has(a.type));
  if (!hasFn) return false;
  if (c.type === 'MemberExpression' && !c.computed && ['test', 'step'].includes(c.property.name) && c.object.type === 'Identifier') return true;
  const root = rootName(c);
  return root === 'Deno' || TEST_ROOTS.has(root);
}

class Scope {
  constructor(parent, depth, testScope, node) { this.parent = parent; this.depth = depth; this.testScope = testScope; this.vars = new Map(); this.span = node ? [node.start, node.end] : [0, Infinity]; }
  find(n) { for (let s = this; s; s = s.parent) if (s.vars.has(n)) return s.vars.get(n); return null; }
}

function children(n) {
  const out = [];
  for (const k of Object.keys(n)) {
    if (k === 'loc') continue;
    const v = n[k];
    if (Array.isArray(v)) v.forEach((x) => x && typeof x.type === 'string' && out.push([x, k]));
    else if (v && typeof v.type === 'string') out.push([v, k]);
  }
  return out;
}
function patIds(p, out) {
  if (!p) return out;
  if (p.type === 'Identifier') out.push(p);
  else if (p.type === 'ObjectPattern') p.properties.forEach((x) => patIds(x.value || x.argument, out));
  else if (p.type === 'ArrayPattern') p.elements.forEach((x) => patIds(x, out));
  else if (p.type === 'RestElement') patIds(p.argument, out);
  else if (p.type === 'AssignmentPattern') patIds(p.left, out);
  return out;
}

/** Declare what `node`'s own statements introduce: let/const/class/function here, `var` hoisted from below (not across functions). */
function declareIn(scope, stmts, fnLevel) {
  const add = (id, extra) => { if (!scope.vars.has(id.name)) scope.vars.set(id.name, { name: id.name, depth: scope.depth, span: scope.span, reads: 0, nestedWrites: 0, ...extra }); };
  const decl = (d) => { for (const x of d.declarations) for (const id of patIds(x.id, [])) add(id, { line: id.loc.start.line, rule: scope.testScope && x.id.type === 'Identifier' && isEmptyInit(x.init) }); };
  const hoistVars = (n) => { if (FN.has(n.type)) return; if (n.type === 'VariableDeclaration' && n.kind === 'var') decl(n); children(n).forEach(([c]) => hoistVars(c)); };
  for (const st of stmts) {
    const d = st.type === 'ExportNamedDeclaration' && st.declaration ? st.declaration : st;
    if (d.type === 'VariableDeclaration' && d.kind !== 'var') decl(d);
    else if ((d.type === 'FunctionDeclaration' || d.type === 'ClassDeclaration') && d.id) add(d.id, { rule: false });
    if (fnLevel) hoistVars(st);
  }
}

/** Classify one resolved reference from its ancestor chain: 'write', 'self' (part of its own write), or 'read'. */
function classify(id, anc, b) {
  const up = (i) => anc[anc.length - 1 - i];
  const stmt = (node) => node && node.type === 'ExpressionStatement';
  let cur = id; let i = 0; let first = null;
  while (up(i) && up(i).node.type === 'MemberExpression' && up(i).node.object === cur) { cur = up(i).node; first = first || cur; i += 1; }
  const p = up(i); const g = up(i + 1);
  if (!p) return 'read';
  const pn = p.node;
  if (pn.type === 'AssignmentExpression' && pn.left === cur && g && stmt(g.node)) {
    // re-initialising (`x = []`, `n = 0`, `x.length = 0`) is a reset, not evidence and not a look at it
    const lenReset = first && first === cur && !cur.computed && cur.property.name === 'length' && pn.right.type === 'Literal' && pn.right.value === 0;
    return (cur === id && isEmptyInit(pn.right)) || lenReset ? 'reset' : 'write';
  }
  if (first && first === cur && !cur.computed && cur.property.name === 'clear' && pn.type === 'CallExpression' && pn.callee === cur && g && stmt(g.node)) return 'reset';
  if (pn.type === 'UpdateExpression' && g && stmt(g.node)) return 'write';
  if (first && first === cur && pn.type === 'CallExpression' && pn.callee === cur && !cur.computed && MUTATORS.has(cur.property.name) && g && (stmt(g.node) || (g.node.type === 'ArrowFunctionExpression' && g.node.body === pn))) return 'write';
  for (let k = anc.length - 1; k >= 0; k -= 1) {
    const a = anc[k].node;
    if (a.type === 'AssignmentExpression' && a.right === (anc[k + 1] ? anc[k + 1].node : id) && a.left.type === 'Identifier' && a.left.name === b.name && anc[k - 1] && stmt(anc[k - 1].node)) return 'self';
  }
  return 'read';
}

function analyse(ast, masked) {
  const seen = new Set(); const testFns = new Set(); const names = new Map();
  const visit = (n, scope, anc, key) => {
    let s = scope;
    if (FN.has(n.type)) {
      s = new Scope(scope, scope.depth + 1, testFns.has(n), n);
      patIds({ type: 'ArrayPattern', elements: n.params }, []).forEach((id) => s.vars.set(id.name, { name: id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false }));
      if (n.type === 'FunctionExpression' && n.id && !s.vars.has(n.id.name)) s.vars.set(n.id.name, { name: n.id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false });
      if (n.body.type === 'BlockStatement') declareIn(s, n.body.body, true);
    } else if (n.type === 'BlockStatement' && !(anc.length && FN.has(anc[anc.length - 1].node.type))) {
      s = new Scope(scope, scope.depth, scope.testScope, n); declareIn(s, n.body, false);
    } else if (/^For(?:In|Of)?Statement$/.test(n.type) || n.type === 'SwitchStatement') {
      s = new Scope(scope, scope.depth, scope.testScope, n);
      const init = n.init || n.left || null;
      if (init && init.type === 'VariableDeclaration') declareIn(s, [init], false);
      if (n.type === 'SwitchStatement') declareIn(s, n.cases.flatMap((c) => c.consequent), false);
    } else if (n.type === 'CatchClause' && n.param) {
      s = new Scope(scope, scope.depth, scope.testScope, n); patIds(n.param, []).forEach((id) => s.vars.set(id.name, { name: id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false }));
    } else if (n.type === 'Program') declareIn(s, n.body, true);
    if (n.type === 'CallExpression' && isTestCall(n)) n.arguments.filter((a) => FN.has(a.type)).forEach((a) => testFns.add(a));
    if (n.type === 'Identifier' && !(anc.length && anc[anc.length - 1].node.type === 'MemberExpression' && key === 'property' && !anc[anc.length - 1].node.computed)) {
      if (!names.has(n.name)) names.set(n.name, []);
      names.get(n.name).push(n.start);
    }
    if (n.type === 'Identifier' && isReference(n, anc[anc.length - 1], key)) {
      const b = s.find(n.name);
      if (b) {
        seen.add(b);
        const kind = classify(n, anc, b);
        if (kind === 'write') { if (s.depth > b.depth) b.nestedWrites += 1; } else if (kind === 'read') b.reads += 1;
      }
    }
    anc.push({ node: n, key });
    children(n).forEach(([c, k]) => visit(c, s, anc, k));
    anc.pop();
  };
  visit(ast, new Scope(null, 0, false), [], null);
  const unseenRead = (b) => {
    // Design guarantee: the type blanker may have erased a read (`x as typeof calls`, a comparison it took for a
    // generic). Report only when the ORIGINAL text mentions the name no more often, inside the binding's scope, than
    // the parse did, so a blanked-away mention can never turn into a finding.
    const [a, z] = b.span; const lit = b.name.replace(/\$/g, '\\$');
    const orig = [...masked.slice(a, Math.min(z, masked.length)).matchAll(new RegExp(`(?:(?<![\\w$.])|(?<=\\.\\.\\.))${lit}(?![\\w$])`, 'g'))].length;
    return orig > (names.get(b.name) || []).filter((at) => at >= a && at < z).length;
  };
  return { seen, findings: () => [...seen].filter((b) => b.rule && b.nestedWrites > 0 && b.reads === 0 && !b.name.startsWith('_') && !unseenRead(b)) };
}

function isReference(n, p, key) {
  if (!p) return true;
  const pn = p.node;
  if (pn.type === 'MemberExpression' && key === 'property' && !pn.computed) return false;
  if (pn.type === 'Property' && key === 'key' && !pn.computed && !pn.shorthand) return false;
  if (pn.type === 'VariableDeclarator' && key === 'id') return false;
  if (/^(?:FunctionDeclaration|FunctionExpression|ClassDeclaration|ClassExpression)$/.test(pn.type) && (key === 'id' || key === 'params')) return false;
  if (/^(?:Labeled|Break|Continue)/.test(pn.type)) return false;
  return true;
}

/** The text from `i` to the end of the block that encloses it. */
function blockRest(m, i) {
  let d = 0;
  for (let k = i; k < Math.min(m.length, i + 50000); k += 1) {
    if (m[k] === '{') d += 1;
    else if (m[k] === '}') { if (d === 0) return m.slice(i, k); d -= 1; }
  }
  return m.slice(i, i + 50000);
}

// What may follow a mention of the binding for it to be a write or a reset (sticky, so no per-name RegExp is built:
// thousands of distinct dynamic patterns flushed the regexp cache and slowed the import-graph pass that runs later).
const WRITE_AFTER = /\s*(?:\.\s*(?:push|add|set|unshift|splice|clear)\s*\(|\.\s*length\s*=(?!=)|\[[^\]]*\]\s*[+\-*|&]?=(?!=)|\+\+|--|[+\-*|&]?=(?!=))/y;
const isWord = (c) => c !== undefined && /[\w$]/.test(c);

/** Mentions of `name` in `text` as whole tokens (not after a `.`, except a spread), as [start, end] pairs. */
function mentions(text, name) {
  const out = [];
  for (let at = text.indexOf(name); at >= 0; at = text.indexOf(name, at + name.length)) {
    const end = at + name.length; const before = text[at - 1];
    if (isWord(before) || isWord(text[end]) || (before === '.' && text.slice(at - 3, at) !== '...')) continue;
    out.push([at, end]);
  }
  return out;
}

/** Is the mention at [at, end] only a write of the binding: `x.push(`, `x = `, `x++`, `++x`, `x.length = ` (a reset counts as a write here)? */
function onlyWrites(text, at, end) {
  if (/(?:\+\+|--)\s*$/.test(text.slice(Math.max(0, at - 12), at))) return true;
  WRITE_AFTER.lastIndex = end;
  return WRITE_AFTER.exec(text) !== null;
}

/**
 * Cheap text pre-filter: an empty-opened binding whose every later mention in its block is a write.
 * Only a pre-filter (acorn decides); it errs towards parsing, except for a name that is mentioned
 * in any other way, which can only be read or shadowed.
 */
function mayHaveCandidate(m) {
  if (!TESTISH.test(m)) return false;
  let seen = 0;
  for (const c of m.matchAll(CANDIDATE)) {
    if (c[1].startsWith('_')) continue;
    if ((seen += 1) > MAX_CANDIDATES) return true; // too many to judge by text: let the parse decide
    const rest = blockRest(m, c.index + c[0].length);
    const hits = mentions(rest, c[1]);
    if (!hits.length || !/=>|\bfunction\b/.test(rest)) continue;
    const redeclared = hits.some(([at]) => /\b(?:const|let|var)\s+$/.test(rest.slice(Math.max(0, at - 12), at)));
    const writes = hits.filter(([at, end]) => onlyWrites(rest, at, end));
    // a mention that is not a write is a read, unless it is the right-hand side of the binding's own write (`n = n + 1`)
    const reads = hits.filter((h) => !writes.includes(h) && !writes.some(([, wend]) => /^\s*[+\-*|&]?=\s*$/.test(rest.slice(wend, h[0]))));
    if (writes.length && (!reads.length || redeclared)) return true;
  }
  return false;
}

/** Is any line longer than MAX_LINE? (one linear pass; a regex for it is slower than the whole analysis) */
function hasLongLine(src) {
  for (let p = 0; p < src.length;) {
    const e = src.indexOf('\n', p);
    const end = e < 0 ? src.length : e;
    if (end - p > MAX_LINE) return true;
    p = end + 1;
  }
  return false;
}

function findUnassertedEvidence(source, file, masked, opts = {}) {
  if (source.length > MAX_BYTES || hasLongLine(source)) {
    return { checked: false, findings: [], reason: `generated or minified (over ${MAX_BYTES / 1024} KB, or a line over ${MAX_LINE.toLocaleString('en-US')} characters)` };
  }
  // the caller's masked text only lines up with the source when no line ending was normalised
  const m = masked && masked.length === source.length ? masked : stripStringsAndComments(source);
  if (opts.prefilter !== false && !mayHaveCandidate(m)) return { checked: true, findings: [] };
  let ast;
  try { ast = parse(TS_EXT.test(file) ? blankTypes(source, m) : source); } catch (err) {
    return { checked: false, findings: [], reason: 'does not parse', diagnostic: diagnosticText(err) };
  }
  const lines = source.split(/\r?\n/);
  let found;
  try { found = analyse(ast, m).findings(); } catch (err) {
    return { checked: false, findings: [], reason: 'too deeply nested to analyse', diagnostic: diagnosticText(err) };
  }
  const findings = found
    .filter((b) => !/gatetest-ok:\s*evidence-never-asserted/.test(`${lines[b.line - 1] || ''}\n${lines[b.line - 2] || ''}`))
    .map((b) => ({ line: b.line, name: b.name }));
  return { checked: true, findings };
}

module.exports = { findUnassertedEvidence, blankTypes };
