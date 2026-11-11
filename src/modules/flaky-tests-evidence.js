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
 * Structure comes from acorn with real scopes (shadowing, closures). acorn
 * cannot parse TypeScript and no type-stripper exists in the repo, so a `.ts`
 * file goes through `blankTypes`, a conservative offset-preserving blanker of
 * the annotation shapes tests use; if the result still does not parse the
 * file is reported NOT CHECKED, never passed.
 */

const { stripStringsAndComments } = require('../core/source-strip');

const TS_EXT = /\.(?:ts|tsx|mts|cts)$/i;
const CANDIDATE = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^\n]*?)?=\s*(?:\[\s*\]|\{\s*\}|new\s+(?:Array|Set|Map)\b|0\b|false\b|""|''|null\b)/g;
const TESTISH = /\b(?:it|test|describe|suite|context|specify|before|after|beforeEach|afterEach|beforeAll|afterAll)\b/;
const TEST_ROOTS = new Set(['it', 'test', 'describe', 'suite', 'context', 'specify', 'fit', 'xit', 'xtest', 'fdescribe', 'xdescribe', 'before', 'after', 'beforeEach', 'afterEach', 'beforeAll', 'afterAll']);
const MUTATORS = new Set(['push', 'add', 'set', 'unshift', 'splice']);
const FN = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);

// ---------------------------------------------------------------- TS blanker
function matchClose(m, i, open, close) {
  let d = 0;
  for (let k = i; k < m.length; k += 1) {
    if (m[k] === open) d += 1;
    else if (m[k] === close && !(close === '>' && m[k - 1] === '=')) { d -= 1; if (d === 0) return k; }
  }
  return -1;
}
/** End of a type starting at `i`: stops (depth 0) at one of `stops`, a newline that ends the type, or a closer. */
function typeEnd(m, i, stops) {
  let d = 0;
  let fnType = false;
  const lead = /^\s*\(/.exec(m.slice(i, i + 20));
  if (lead) { const c = matchClose(m, i + lead[0].length - 1, '(', ')'); fnType = c > 0 && /^\s*=>/.test(m.slice(c + 1, c + 5)) && !/^\s*\(/.test(m.slice(i + lead[0].length, c)); }
  for (let k = i; k < m.length; k += 1) {
    const c = m[k];
    if (d === 0 && stops.includes('#') && c === '=' && m[k + 1] === '>') { if (!fnType) return k; fnType = false; }
    if (d === 0 && c !== '\n' && stops.includes(c) && !(c === '=' && m[k + 1] === '>') && !(c === '{' && /(?:^|[|&:<,(]|\bis)\s*$/.test(m.slice(i, k)))) return k;
    if ('([{<'.includes(c)) d += 1;
    else if (')]}>'.includes(c) && !(c === '>' && m[k - 1] === '=')) { if (d === 0) return k; d -= 1; }
    else if (d === 0 && c === '\n' && stops.includes('\n') && m.slice(i, k).trim() !== '' && !/[|&:<,(=]\s*$/.test(m.slice(i, k)) && !/^\s*[|&.?:]/.test(m.slice(k + 1, k + 600))) return k;
  }
  return m.length;
}
function blank(out, a, b) { for (let k = a; k < b; k += 1) if (out[k] !== '\n') out[k] = ' '; }

function blankParams(m, out, open) {
  const close = matchClose(m, open, '(', ')');
  if (close < 0) return;
  let seg = open + 1;
  while (seg < close) {
    let d = 0; let colon = -1; let eq = -1; let end = close;
    for (let k = seg; k < close; k += 1) {
      const c = m[k];
      if ('([{<'.includes(c)) d += 1;
      else if (')]}>'.includes(c) && !(c === '>' && m[k - 1] === '=')) d -= 1;
      else if (d === 0 && c === '=' && m[k + 1] !== '>' && colon < 0 && eq < 0) eq = k;
      else if (d === 0 && c === ':' && colon < 0 && eq < 0) colon = k;
      else if (d === 0 && c === ',') { end = k; break; }
    }
    if (/^\s*this\b/.test(m.slice(seg, seg + 10))) blank(out, seg, Math.min(end + 1, close));
    else if (colon >= 0 && colon < end) {
      const stop = typeEnd(m, colon + 1, '=,');
      let from = colon; while (from > seg && /\s/.test(m[from - 1])) from -= 1;
      if (m[from - 1] === '?') from -= 1;
      blank(out, from, Math.min(stop, end));
    }
    each(/\b(?:public|private|protected|readonly)\s+(?=[A-Za-z_$])/g, m.slice(seg, end), (r) => blank(out, seg + r.index, seg + r.index + r[0].length));
    seg = end + 1;
  }
  return close;
}

function isParamList(m, open, close) {
  const prev = m.slice(Math.max(0, open - 80), open);
  if (/\b(?:if|while|for|switch|catch|with|typeof|await|case)\s*$/.test(prev)) return false;
  const after = m.slice(close + 1, close + 3000);
  const arrowCtx = /(?:=|\(|,|:|return|=>)\s*(?:async\s*)?(?:<[^()]*>\s*)?$/.test(prev);
  const fnCtx = /\bfunction\b[^()]*$/.test(prev) || /(?:^|\n)[ \t]*(?:(?:public|private|protected|static|async|override|get|set)\s+)*\*?[\w$]*(?:<[^()]*>)?\s*$/.test(prev);
  if (/^\s*=>/.test(after)) return true;
  if (/^\s*\{/.test(after)) return fnCtx || /\)\s*$|[\w$>]\s*$/.test(prev);
  const r = /^\s*:\s*/.exec(after);
  if (!r) return false;
  const tail = m.slice(typeEnd(m, close + 1 + r[0].length, '{=\n;#')).trimStart();
  return tail.startsWith('=>') ? arrowCtx || fnCtx : tail.startsWith('{') && fnCtx;
}

const ident = '[A-Za-z_$][\\w$]*';
const each = (re, m, fn) => { let r; while ((r = re.exec(m))) fn(r, re); };

/** `interface`, `type` aliases, `import type`/`export type`, inline `type` specifiers. */
function blankDecls(m, out) {
  const decl = new RegExp(`^[ \\t]*(?:export\\s+)?(?:declare\\s+)?(?:interface\\s+${ident}|type\\s+${ident}(?=\\s*[<=]))|^[ \\t]*(?:import|export)\\s+type\\s`, 'gm');
  each(decl, m, (r) => {
    let e;
    if (/interface/.test(r[0])) { const o = m.indexOf('{', r.index); e = o < 0 ? m.length : matchClose(m, o, '{', '}') + 1; }
    else if (/^\s*(?:import|export)\s+type\s*$/.test(r[0])) { const f = /\bfrom\s*["'`][^\n]*?["'`]/g; f.lastIndex = decl.lastIndex; const fm = f.exec(m); e = fm ? fm.index + fm[0].length : m.indexOf('\n', r.index); if (m[e] === ';') e += 1; }
    else { e = typeEnd(m, Math.max(m.indexOf('=', decl.lastIndex) + 1, decl.lastIndex), ';\n'); if (m[e] === ';') e += 1; }
    blank(out, r.index, e); decl.lastIndex = Math.max(e, decl.lastIndex);
  });
  each(/\b(?:import|export)\s*\{[^}]*\}/g, m, (r) => { for (const t of r[0].matchAll(/(?<=[{,]\s*)type\s+(?=[A-Za-z_$])/g)) blank(out, r.index + t.index, r.index + t.index + 4); });
}

/** Annotations on variables, catch clauses, parameters and return types. */
function blankBindings(m, out) {
  each(new RegExp(`\\b(?:const|let|var)\\s+(?:${ident}|\\{[^}]*\\}|\\[[^\\]]*\\])\\s*!?\\s*(:)`, 'g'), m, (r) => { const c = r.index + r[0].length - 1; blank(out, c, typeEnd(m, c + 1, '=;\n,')); });
  each(new RegExp(`\\bcatch\\s*\\(\\s*${ident}\\s*(:\\s*[^)]*)\\)`, 'g'), m, (r) => blank(out, r.index + r[0].length - r[1].length - 1, r.index + r[0].length - 1));
  for (let i = 0; i < m.length; i += 1) {
    if (m[i] !== '(') continue;
    const close = matchClose(m, i, '(', ')');
    if (close < 0 || !isParamList(m, i, close)) continue;
    blankParams(m, out, i);
    const ret = /^\s*:/.exec(m.slice(close + 1, close + 40));
    if (!ret) continue;
    const from = close + ret[0].length; const e = typeEnd(m, from + 1, '{=\n;#');
    blank(out, from, e);
    // acorn rejects a line break before `=>`: move the arrow up to where the return type began
    if (m.startsWith('=>', e) && m.slice(from, e).includes('\n') && m[from] !== '\n' && m[from + 1] !== '\n') { out[from] = '='; out[from + 1] = '>'; blank(out, e, e + 2); }
  }
}

/** `as T`, `satisfies T`, non-null `!`, generic call arguments, generic arrows. */
function blankExpressions(m, out) {
  each(/\b(?:as|satisfies)\s+(?=[A-Za-z_${(["'`|])/g, m, (r, re) => {
    if (!/\s/.test(m[r.index - 1] || '')) return;
    const stmt = m.slice(m.lastIndexOf('\n', r.index) + 1, r.index);
    if ((/^\s*(?:import|export)\b/.test(stmt) && !/=/.test(stmt)) || /\b(?:import|export)\s*\{[^}]*$/.test(m.slice(Math.max(0, r.index - 600), r.index))) return;
    const e = typeEnd(m, re.lastIndex, ',;)]}\n'); blank(out, r.index, e); re.lastIndex = e;
  });
  each(/[\w$)\]]!(?=[\s.[),;\]}:?])/g, m, (r) => { if (!/^\s*=/.test(m.slice(r.index + 2, r.index + 4))) out[r.index + 1] = ' '; });
  each(new RegExp(`(${ident})(<)`, 'g'), m, (r) => {
    const o = r.index + r[1].length; const c = matchClose(m, o, '<', '>'); const inner = c > 0 ? m.slice(o + 1, c) : '';
    if (c > 0 && /^[\w$.,\s[\]|&{}:?;()=<>'"-]*$/.test(inner) && !/&&|\|\|/.test(inner) && (inner.match(/\(/g) || []).length === (inner.match(/\)/g) || []).length && /^\s*[(`]/.test(m.slice(c + 1, c + 4)) && !/^(?:if|while|for|return)$/.test(r[1])) blank(out, o, c + 1);
  });
  each(/<[^<>()]*(?:<[^<>()]*>[^<>()]*)*>(?=\s*\()/g, m, (r) => { if (/[=:(,]\s*(?:async\s*)?$/.test(m.slice(Math.max(0, r.index - 30), r.index))) blank(out, r.index, r.index + r[0].length); });
}

/** Class members: modifiers, field annotations, `implements`. */
function blankClasses(m, out) {
  each(/\bimplements\s+[^{]+(?=\{)/g, m, (r) => blank(out, r.index, r.index + r[0].length));
  each(new RegExp(`\\b(?:class\\s+${ident}|extends\\s+[\\w$.]+)(<[^{}]*>)(?=\\s*(?:extends|implements|\\{))`, 'g'), m, (r) => blank(out, r.index + r[0].length - r[1].length, r.index + r[0].length));
  each(/^([ \t]*(?:static\s+)?)((?:(?:public|private|protected|readonly|override|abstract|declare)\s+)+)(?=[\w$#[*])/gm, m, (r) => blank(out, r.index + r[1].length, r.index + r[0].length));
  each(/\bclass\b[^{]*\{/g, m, (r) => {
    const open = r.index + r[0].length - 1; const close = matchClose(m, open, '{', '}'); if (close < 0) return;
    let d = 0;
    for (let k = open; k < close; k += 1) {
      if ('{([<'.includes(m[k]) && m[k] !== '<') d += 1; else if ('})]'.includes(m[k])) d -= 1;
      if (d === 1 && (m[k] === '\n' || k === open)) {
        const f = new RegExp(`^[ \\t]*(?:(?:static|public|private|protected|readonly|override|abstract|declare)\\s+)*(?:${ident})([?!]?\\s*)(:)`).exec(m.slice(k + 1, k + 120));
        if (f) { const c = k + 1 + f[0].length - 1; blank(out, c - f[1].length, typeEnd(m, c + 1, '=;\n')); }
      }
    }
  });
}

/** Blank type syntax in `raw` (offsets preserved); returns the new source. */
function blankTypes(raw, masked) {
  const m = masked || stripStringsAndComments(raw);
  const out = raw.split('');
  blankDecls(m, out); blankClasses(m, out); blankBindings(m, out); blankExpressions(m, out);
  return out.join('');
}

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
  constructor(parent, depth, testScope) { this.parent = parent; this.depth = depth; this.testScope = testScope; this.vars = new Map(); }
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
  const add = (id, extra) => { if (!scope.vars.has(id.name)) scope.vars.set(id.name, { name: id.name, depth: scope.depth, reads: 0, nestedWrites: 0, ...extra }); };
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
  if (pn.type === 'AssignmentExpression' && pn.left === cur && g && stmt(g.node)) return 'write';
  if (pn.type === 'UpdateExpression' && g && stmt(g.node)) return 'write';
  if (first && first === cur && pn.type === 'CallExpression' && pn.callee === cur && !cur.computed && MUTATORS.has(cur.property.name) && g && (stmt(g.node) || (g.node.type === 'ArrowFunctionExpression' && g.node.body === pn))) return 'write';
  for (let k = anc.length - 1; k >= 0; k -= 1) {
    const a = anc[k].node;
    if (a.type === 'AssignmentExpression' && a.right === (anc[k + 1] ? anc[k + 1].node : id) && a.left.type === 'Identifier' && a.left.name === b.name && anc[k - 1] && stmt(anc[k - 1].node)) return 'self';
  }
  return 'read';
}

function analyse(ast) {
  const seen = new Set(); const testFns = new Set();
  const visit = (n, scope, anc, key) => {
    let s = scope;
    if (FN.has(n.type)) {
      s = new Scope(scope, scope.depth + 1, testFns.has(n));
      patIds({ type: 'ArrayPattern', elements: n.params }, []).forEach((id) => s.vars.set(id.name, { name: id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false }));
      if (n.type === 'FunctionExpression' && n.id && !s.vars.has(n.id.name)) s.vars.set(n.id.name, { name: n.id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false });
      if (n.body.type === 'BlockStatement') declareIn(s, n.body.body, true);
    } else if (n.type === 'BlockStatement' && !(anc.length && FN.has(anc[anc.length - 1].node.type))) {
      s = new Scope(scope, scope.depth, scope.testScope); declareIn(s, n.body, false);
    } else if (/^For(?:In|Of)?Statement$/.test(n.type) || n.type === 'SwitchStatement') {
      s = new Scope(scope, scope.depth, scope.testScope);
      const init = n.init || n.left || null;
      if (init && init.type === 'VariableDeclaration') declareIn(s, [init], false);
      if (n.type === 'SwitchStatement') declareIn(s, n.cases.flatMap((c) => c.consequent), false);
    } else if (n.type === 'CatchClause' && n.param) {
      s = new Scope(scope, scope.depth, scope.testScope); patIds(n.param, []).forEach((id) => s.vars.set(id.name, { name: id.name, depth: s.depth, reads: 0, nestedWrites: 0, rule: false }));
    } else if (n.type === 'Program') declareIn(s, n.body, true);
    if (n.type === 'CallExpression' && isTestCall(n)) n.arguments.filter((a) => FN.has(a.type)).forEach((a) => testFns.add(a));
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
  return { seen, findings: () => [...seen].filter((b) => b.rule && b.nestedWrites > 0 && b.reads === 0 && !b.name.startsWith('_')) };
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
  for (let k = i; k < m.length; k += 1) {
    if (m[k] === '{') d += 1;
    else if (m[k] === '}') { if (d === 0) return m.slice(i, k); d -= 1; }
  }
  return m.slice(i);
}

/**
 * Cheap text pre-filter: an empty-opened binding whose every later mention in its block is a write.
 * Only a pre-filter (acorn decides); it errs towards parsing, except for a name that is mentioned
 * in any other way, which can only be read or shadowed.
 */
function mayHaveCandidate(m) {
  if (!TESTISH.test(m)) return false;
  for (const c of m.matchAll(CANDIDATE)) {
    if (c[1].startsWith('_')) continue;
    const n = c[1].replace(/\$/g, '\\$');
    const rest = blockRest(m, c.index + c[0].length);
    const writes = new RegExp(`\\b${n}\\s*(?:\\.\\s*(?:push|add|set|unshift|splice)\\s*\\(|\\[[^\\]]*\\]\\s*[+\\-*|&]?=(?!=)|\\+\\+|--|[+\\-*|&]?=(?!=)(?:\\s*${n}\\b)?)|(?:\\+\\+|--)\\s*${n}\\b`, 'g');
    const left = rest.replace(writes, ' ');
    if ((!new RegExp(`(?<![\\w$.])${n}(?![\\w$])`).test(left) || new RegExp(`\\b(?:const|let|var)\\s+${n}\\b`).test(rest)) && writes.test(rest) && /=>|\bfunction\b/.test(rest)) return true;
  }
  return false;
}

/**
 * @returns {{checked: boolean, findings: {line:number,name:string}[], reason?: string}}
 *   `checked: false` when the file could not be parsed (never a pass).
 */
function findUnassertedEvidence(source, file, masked) {
  // the caller's masked text only lines up with the source when no line ending was normalised
  const m = masked && masked.length === source.length ? masked : stripStringsAndComments(source);
  if (!mayHaveCandidate(m)) return { checked: true, findings: [] };
  let ast;
  try { ast = parse(TS_EXT.test(file) ? blankTypes(source, m) : source); } catch (err) {
    return { checked: false, findings: [], reason: `does not parse (${String(err && err.message).slice(0, 60)})` };
  }
  const lines = source.split(/\r?\n/);
  const findings = analyse(ast).findings()
    .filter((b) => !/gatetest-ok:\s*evidence-never-asserted/.test(`${lines[b.line - 1] || ''}\n${lines[b.line - 2] || ''}`))
    .map((b) => ({ line: b.line, name: b.name }));
  return { checked: true, findings };
}

module.exports = { findUnassertedEvidence, blankTypes, _pre: mayHaveCandidate };
