'use strict';

/**
 * compensationScope (#17804) — resources created where a failure cannot reach
 * their undo. Measured on Tallrig's tenant provisioner:
 *
 *   between    A statement that can throw (an `await`) sits BETWEEN a create and
 *              the try / finally / `.catch` that undoes it: `CREATE ROLE` ran,
 *              `CREATE DATABASE` threw in the same callback, the rollback below
 *              never ran, an orphan login role per failure.
 *   after      A REVOKE / GRANT / ALTER that locks down what the compensating
 *              try just created, or a create, sits AFTER that try with no undo
 *              and a later await that can throw.
 *   swallowed  The undo's own failure is swallowed (`.catch(() => {})`).
 *   unchecked  The undo is a helper whose chain of calls is longer than the
 *              three levels this reads: NOT CHECKED (info), never silent.
 *
 * QUIET by design: `const r = await create(); try { use(r) } catch { undo(r) }`
 * with NOTHING between create and try; a create inside its own try; an await
 * inside a function that is only DEFINED between them, never called; a step
 * inside its own compensating try.
 *
 * Structure from the statement tree (code-tree.js). SQL comes from the one
 * extractor (sql-in-code.js). An undo is recognised by what it DOES: a SQL
 * DROP / REVOKE, an undo-verb call, or a helper defined in this file whose
 * body (up to three calls deep) reaches one. A helper defined elsewhere is
 * paired by the values in its arguments.
 */

const { buildTree, flatten } = require('./code-tree');
const { sqlInStatement, literals, keysOf, isSqlShaped, hasSqlCallee, sqlTagPath, detectSqlTags } = require('./sql-in-code');

/** Over this many lines a file is NOT CHECKED for compensation (the analysis is not linear). */
const MAX_LINES = 20000;
const HELPER_DEPTH = 3;
/**
 * Per-file work budget: abstract steps (deterministic; a wall clock would make the
 * same file NOT CHECKED on a loaded machine and checked on an idle one). 15M steps
 * is about half a second. Over it, the file is NOT CHECKED (RangeError -> caller).
 */
const MAX_STEPS = 15000000;

function makeBudget() {
  let steps = 0;
  return (n = 1) => {
    steps += n;
    if (steps > MAX_STEPS) throw new ScopeBudgetError(`compensation analysis stopped after ${MAX_STEPS} steps (work budget)`);
  };
}

const CREATE_VERBS = new Set(['create', 'provision', 'allocate', 'register', 'spawn', 'mint', 'issue']);
const UNDO_VERBS = new Set(['delete', 'del', 'remove', 'destroy', 'drop', 'revoke', 'deprovision', 'teardown', 'cleanup', 'deallocate', 'unregister', 'terminate', 'rollback', 'undo']);
const ONE_WORD_UNDO = new Set(['delete', 'del', 'remove', 'destroy', 'drop', 'revoke', 'terminate']);
// Things named create* that are not resources anyone must give back.
const NOT_RESOURCE_NOUNS = new Set(['element', 'textnode', 'documentfragment', 'comment', 'event', 'context', 'ref', 'store', 'hash', 'hmac', 'cipher', 'decipher', 'sign', 'verify', 'readstream', 'writestream', 'interface', 'error', 'logger', 'proxy', 'signal', 'ecdh', 'range', 'treewalker', 'selector', 'memo']);
const NOT_RESOURCE_RECEIVERS = new Set(['document', 'window', 'react', 'crypto', 'fs', 'path', 'zlib', 'readline', 'object', 'array', 'buffer', 'url', 'util', 'os', 'assert']);
const SQL_KINDS = 'ROLE|USER|DATABASE|SCHEMA|EXTENSION|BUCKET|TABLE|VIEW|INDEX|SEQUENCE|SERVER|SUBSCRIPTION|PUBLICATION';
const SQL_OP_RE = new RegExp(`\\b(CREATE|DROP)\\s+(${SQL_KINDS})\\b`, 'i');
const HEAD_RE = /^(?:(?:const|let|var)\s+([\w$]+)(?:\s*:\s*[^=]+)?\s*=\s*|([\w$.]+)\s*=\s*)?(?:return\s+)?(?:await\s+)?(?:void\s+)?((?:[\w$]+\??\.)*[\w$]+)\s*(?:<[^>()]*>)?\(/;
const FN_HEAD_RE = /^(?:export\s+)?(?:async\s+)?function\b|^(?:(?:public|private|protected|static|async|get|set)\s+)*(?!if\b|for\b|while\b|switch\b|catch\b|with\b)[\w$]+\s*\([^)]*\)\s*(?::\s*[^{]+)?$|^(?:export\s+)?(?:const|let|var)\s+[\w$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>\s*$/;
const IF_PREFIX_RE = /^(?:else\s+)?if\s*\((?:[^()]|\([^()]*\))*\)\s*/;
const LOG_RE = /^(?:await\s+)?(?:console|logger|log)\b/;
const NOOP_CATCH_RE = /\.catch\(\s*(?:noop|(?:async\s*)?\(\s*[\w$]*\s*\)\s*=>\s*(?:null|undefined|void 0|\{\s*\}))\s*\)/;
// An await that cannot throw is not a hazard: Promise.resolve(...), await null / undefined.
const CANNOT_THROW_RE = /^(?:(?:const|let|var)\s+[\w$]+\s*=\s*)?await\s+(?:Promise\.resolve\s*\(|null\b|undefined\b|void\s+0\b)/;

const norm = (w) => (w === 'user' ? 'role' : w.replace(/ies$/, 'y').replace(/s$/, ''));
const words = (name) => name.replace(/([a-z0-9])([A-Z])/g, '$1_$2').toLowerCase().split('_').filter(Boolean);
const idents = (t) => (t.match(/[A-Za-z_$][\w$]*/g) || []).filter((w) => !['await', 'new', 'this', 'const', 'let', 'var', 'true', 'false', 'null', 'undefined', 'async'].includes(w));
const keysMatch = (a, b) => a.size === 0 || b.size === 0 || [...a].some((k) => b.has(k));

/** A type-level member (`removeContainer(id: string): Promise<void>` in an interface) is not a call. */
function isDeclaration(st) {
  if (!/\bawait\b|=/.test(st.m) && /\)\s*\??:\s*\S/.test(st.m)) return true;
  for (let n = st.parent; n; n = n.parent) if (/^(?:export\s+)?(?:declare\s+)?(?:interface|type|enum|namespace)\b/.test(n.m)) return true;
  return false;
}

/** SQL a statement runs: literal arguments, or the literals of the variable it passes (`query(ddl)`). */
function sqlOf(st, args, vars) {
  const direct = sqlInStatement(st.m, st.r, vars.tags);
  if (direct.length) return direct;
  const arg = /^\s*([A-Za-z_$][\w$]*)\s*[,)]/.exec(args);
  const def = arg && vars.get(arg[1]);
  return def && hasSqlCallee(st.m, vars.tags) ? def : [];
}

/** The called path of a statement (`a.b.c`), or null. */
function headCallee(st) {
  const text = st.m.replace(IF_PREFIX_RE, '');
  const h = HEAD_RE.exec(text);
  return h ? h[3] : (sqlTagPath(text) || null);
}

function createOrUndoByName(callee, args, assigned, base) {
  const segs = callee.replace(/\?/g, '').split('.');
  const last = segs[segs.length - 1];
  const w = words(last);
  const lone = w.length === 1 && segs.length > 1;
  const recv = (segs[segs.length - 2] || '').toLowerCase();
  const noun = norm(lone ? recv : w[w.length - 1] || '');
  const argKeys = new Set(idents(args));
  if ((w.length >= 2 || lone) && CREATE_VERBS.has(w[0])) {
    if (NOT_RESOURCE_NOUNS.has(noun) || NOT_RESOURCE_RECEIVERS.has(recv) || NOT_RESOURCE_RECEIVERS.has((segs[0] || '').toLowerCase())) return [];
    const keys = new Set(argKeys);
    if (assigned) keys.add(assigned);
    return [{ ...base, op: 'create', noun, keys }];
  }
  if ((w.length >= 2 && UNDO_VERBS.has(w[0])) || (lone && ONE_WORD_UNDO.has(w[0]))) {
    return [{ ...base, op: 'undo', noun, keys: argKeys, helper: w.length >= 2 }];
  }
  return [];
}

/** Creates, undos and hardening steps a statement performs (memoised on the node). */
function opsOf(st, vars) {
  if (st._ops) return st._ops;
  st._ops = computeOps(st, vars);
  return st._ops;
}

function computeOps(st, vars) {
  if (isDeclaration(st)) return [];
  const text = st.m.replace(IF_PREFIX_RE, '');
  const h = HEAD_RE.exec(text) || (sqlTagPath(text, vars.tags) ? { 0: '', 3: 'sql' } : null);
  if (!h) return [];
  const args = text.slice(h[0].length);
  const argKeys = new Set(idents(args));
  const base = { callee: h[3], line: st.line + 1, st };
  const out = [];
  for (const q of sqlOf(st, args, vars)) {
    const keys = q.keys.size ? q.keys : argKeys;
    const m = SQL_OP_RE.exec(q.sql);
    const hard = !m && /^\s*(REVOKE|GRANT|ALTER)\b/i.exec(q.sql);
    if (hard) out.push({ ...base, op: 'harden', noun: '', keys, callee: hard[1].toUpperCase(), sql: true });
    if (m) out.push({ ...base, op: m[1].toUpperCase() === 'CREATE' ? 'create' : 'undo', noun: norm(m[2].toLowerCase()), keys, callee: `${m[1].toUpperCase()} ${m[2].toUpperCase()}`, sql: true });
  }
  if (out.length) return out;
  return createOrUndoByName(h[3], args, h[1] || h[2], base);
}

/** `const ddl = \`CREATE ROLE ...\`` -> name -> its SQL literals, so `query(ddl)` can be read. */
function variables(flat, tags) {
  const vars = new Map();
  for (const n of flat) {
    const m = /^(?:const|let|var)\s+([\w$]+)(?:\s*:\s*[^=]+)?\s*=/.exec(n.m);
    if (!m) continue;
    const lits = literals(n.r).filter((l) => isSqlShaped(l.body) && /\b(?:CREATE|DROP)\b/i.test(l.body));
    if (lits.length) vars.set(m[1], lits.map((l) => ({ sql: l.body, keys: keysOf(l.body) })));
  }
  vars.tags = tags;
  return vars;
}

/** Function definitions in the file by name -> block node. */
function definitions(flat) {
  const defs = new Map();
  for (const n of flat) {
    if (n.kind !== 'block') continue;
    const m = /^(?:export\s+)?(?:async\s+)?function\s+([\w$]+)|^(?:(?:public|private|protected|static|async)\s+)*([\w$]+)\s*\(|^(?:export\s+)?(?:const|let|var)\s+([\w$]+)\s*=\s*(?:async\s*)?\(/.exec(n.m);
    const name = m && (m[1] || m[2] || m[3]);
    if (name && FN_HEAD_RE.test(n.m)) defs.set(name, n);
  }
  return defs;
}

/**
 * What a helper defined in this file undoes: follow the CALLS in its body, not
 * its name. Returns { nouns, exhausted } (exhausted: a deeper helper call was
 * not followed), or null when the helper is not defined here.
 */
function closure(name, ctx, depth = 1, seen = new Set()) {
  const top = depth === 1 && seen.size === 0;
  if (top && ctx.closures.has(name)) return ctx.closures.get(name);
  const result = closureUncached(name, ctx, depth, seen);
  if (top) ctx.closures.set(name, result);
  return result;
}

function closureUncached(name, ctx, depth, seen) {
  const def = ctx.defs.get(name);
  if (!def) return null;
  const out = { nouns: new Set(), exhausted: false };
  if (seen.has(name)) return out;
  seen.add(name);
  for (let i = def.idx + 1; i <= def.last; i += 1) {
    ctx.tick();
    const node = ctx.flat[i];
    const callee = headCallee(node);
    const inner = callee && callee.split('.').pop() !== name && ctx.defs.has(callee.split('.').pop()) ? callee.split('.').pop() : null;
    if (inner) {
      if (depth >= HELPER_DEPTH) { out.exhausted = true; continue; }
      const c = closure(inner, ctx, depth + 1, seen);
      if (c) { c.nouns.forEach((x) => out.nouns.add(x)); out.exhausted = out.exhausted || c.exhausted; }
      continue;
    }
    for (const o of opsOf(node, ctx.vars)) if (o.op === 'undo') out.nouns.add(o.noun);
  }
  return out;
}

/** 'yes' | 'no' | 'unknown': does undo `u` answer create `c`? */
function cover(u, c, ctx) {
  ctx.tick();
  const same = u.noun === c.noun && keysMatch(u.keys, c.keys);
  if (u.sql || !u.helper) return same ? 'yes' : 'no';
  const cl = closure(u.callee.split('.').pop(), ctx);
  if (cl) {
    if (cl.nouns.has(c.noun)) return 'yes';
    return cl.exhausted ? 'unknown' : 'no';
  }
  return (same || (u.keys.size > 0 && keysMatch(u.keys, c.keys))) ? 'yes' : 'no';
}

// A callback passed as an ARGUMENT and not awaited / returned (`process.once('SIGTERM', async () => {...})`,
// `emitter.on('x', async () => ...)`) does not run inline: its awaits are not between anything.
const CALLBACK_ARG_RE = /\(.*(?:=>|function\s*\([^)]*\))\s*$/;
const INLINE_HEAD_RE = /^(?:(?:const|let|var)\s+[\w$]+\s*=\s*)?(?:await|return|yield)\b/;
const isDeferredCallback = (n) => CALLBACK_ARG_RE.test(n.m) && !INLINE_HEAD_RE.test(n.m) && !FN_HEAD_RE.test(n.m);
// Where a callback argument starts (block- or expression-bodied): awaits after this point do not run inline.
const CALLBACK_START_RE = /(?:async\s+)?(?:\([^)]*\)|[\w$]+)\s*=>|(?:async\s+)?function\s*\(/;

const isRootHead = (n) => !n.parent || FN_HEAD_RE.test(n.m) || (n.kind === 'block' && isDeferredCallback(n));

// Iterative with path caching: thousands of nested blocks neither overflow the stack nor re-climb per node.
const fnRoot = (node) => {
  if (node._root !== undefined) return node._root;
  const path = [node];
  let r = null;
  for (let n = node.parent; n; n = n.parent) {
    if (n._root !== undefined && !isRootHead(n)) { r = n._root; break; }
    if (isRootHead(n)) { r = n; break; }
    path.push(n);
  }
  for (const p of path) p._root = r;
  return r;
};

/** Undos in a block: recognised undo ops, plus calls to helpers defined here whose bodies reach one. */
function undoOpsIn(block, ctx) {
  const undos = [];
  for (let i = block.idx + 1; i <= block.last; i += 1) {
    const node = ctx.flat[i];
    const direct = opsOf(node, ctx.vars).filter((o) => o.op === 'undo');
    if (direct.length) { undos.push(...direct); continue; }
    const callee = headCallee(node);
    const name = callee && callee.split('.').pop();
    const cl = name && closure(name, ctx);
    if (cl && (cl.nouns.size || cl.exhausted)) {
      undos.push({ op: 'undo', helper: true, noun: '', callee, keys: new Set(idents(node.m.slice(node.m.indexOf('(')))), line: node.line + 1, st: node });
    }
  }
  return undos;
}

/** Undo scopes: catch / finally blocks (scope starts at their try) and `.catch(` callbacks. */
function undoScopes(flat, ctx) {
  const scopes = [];
  for (const n of flat) {
    if (n.kind !== 'block') continue;
    const isCatchBlock = /^(?:catch\b|finally\b)/.test(n.m);
    const isPromiseCatch = !isCatchBlock && /\.catch\(\s*(?:async\s*)?(?:\([^)]*\)|[\w$]+)\s*(?::[^=]+)?=>\s*$/.test(n.m);
    if (!isCatchBlock && !isPromiseCatch) continue;
    let tryNode = null;
    if (isCatchBlock) {
      const sibs = n.parent.items;
      for (let i = sibs.indexOf(n) - 1; i >= 0; i -= 1) {
        if (sibs[i].m === 'try') { tryNode = sibs[i]; break; }
        if (!/^catch\b/.test(sibs[i].m)) break;
      }
      if (!tryNode) continue;
    }
    const undos = undoOpsIn(n, ctx);
    if (undos.length === 0) continue;
    scopes.push({ block: n, tryNode, start: tryNode ? tryNode.idx : n.idx, end: n.last, undos, root: fnRoot(n), ctx });
  }
  return scopes;
}

// An await after the start of a callback ARGUMENT (`bus.on('x', async () => await f())`) is not inline.
const awaitsInline = (m) => {
  if (INLINE_HEAD_RE.test(m)) return /\bawait\b/.test(m);
  const cut = m.search(CALLBACK_START_RE);
  return /\bawait\b/.test(cut >= 0 ? m.slice(0, cut) : m);
};

const throwing = (n) => {
  if (n._thr === undefined) {
    n._thr = awaitsInline(n.m) && !CANNOT_THROW_RE.test(n.m) && !/^\s*throw\b/.test(n.m) && !LOG_RE.test(n.m) && !/^(?:export\s+)?(?:async\s+)?function\b/.test(n.m);
  }
  return n._thr;
};

const insideTry = (node, scope) => Boolean(scope.tryNode && node.idx > scope.tryNode.idx && node.idx <= scope.tryNode.last);

/** The best cover of `c` by the undos of `scope`: 'yes' > 'unknown' > 'no'. */
function scopeCover(scope, c) {
  let best = 'no';
  for (const u of scope.undos) {
    const r = cover(u, c, scope.ctx);
    if (r === 'yes') return 'yes';
    if (r === 'unknown') best = 'unknown';
  }
  return best;
}

/** Scopes whose try contains the create (computed once per create). */
function ownersOf(c, scopes) {
  if (!c._owners) c._owners = scopes.filter((o) => insideTry(c.st, o));
  return c._owners;
}

function betweenFindings(scope, creates, scopes, flat) {
  const out = [];
  for (const c of creates) {
    scope.ctx.tick();
    if (c.st.idx > scope.start || insideTry(c.st, scope)) continue;
    const cov = scopeCover(scope, c);
    if (cov === 'no') continue;
    // A create inside ANOTHER scope's try that undoes it is that scope's business.
    if (ownersOf(c, scopes).some((o) => o !== scope && scopeCover(o, c) === 'yes')) continue;
    let first = null;
    for (let i = c.st.idx + 1; i < scope.start; i += 1) {
      scope.ctx.tick();
      const n = flat[i];
      // An await inside a function only DEFINED here (never called inline) does not run between.
      if (throwing(n) && fnRoot(n) === scope.root) { first = n; break; }
    }
    if (!first) continue;
    out.push({
      kind: cov === 'yes' ? 'between' : 'unchecked', line: c.line, callee: c.callee, undo: scope.undos[0].callee,
      tryLine: flat[scope.start].line + 1, throwLine: first.line + 1,
    });
  }
  return out;
}

/**
 * A step that locks down or finishes a resource the compensating try just
 * made (`REVOKE ALL ON DATABASE d FROM PUBLIC`, `GRANT ... TO role`) and sits
 * AFTER the try: if it throws, the resource stays, open, and no undo runs.
 * Paired by the value the CREATE named. A step inside its own compensating
 * try is covered. One finding per scope, the first step.
 */
function hardeningFindings(scopes, flat, ctx) {
  const out = [];
  // Index once: the throwing hardening steps outside every try, in order (binary-searched per scope).
  const steps = [];
  for (let i = 0; i < flat.length; i += 1) {
    ctx.tick();
    if (!ctx.mask[i] && throwing(flat[i])) {
      const harden = opsOf(flat[i], ctx.vars).find((o) => o.op === 'harden' && o.keys.size > 0);
      if (harden) steps.push({ idx: i, node: flat[i], step: harden, root: fnRoot(flat[i]) });
    }
  }
  if (steps.length === 0) return out;
  for (const s of scopes) {
    if (!s.tryNode) continue;
    const made = [];
    for (let i = s.tryNode.idx + 1; i <= s.tryNode.last; i += 1) { ctx.tick(); made.push(...opsOf(flat[i], ctx.vars).filter((o) => o.op === 'create')); }
    if (made.length === 0) continue;
    let lo = 0;
    let hi = steps.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (steps[mid].idx <= s.end) lo = mid + 1; else hi = mid; }
    for (let k = lo; k < steps.length; k += 1) {
      ctx.tick();
      const h = steps[k];
      if (h.root !== s.root) continue;
      const c = made.find((m) => keysMatch(m.keys, h.step.keys));
      if (!c) continue;
      out.push({ kind: 'after', line: h.step.line, callee: `${h.step.callee} (after ${c.callee} at line ${c.line})`, undo: s.undos[0].callee, tryLine: flat[s.start].line + 1, throwLine: h.step.line });
      break;
    }
  }
  return out;
}

function afterFindings(scopes, creates, flat, ctx) {
  const out = [];
  const scopesByRoot = new Map();
  for (const sc of scopes) { if (!scopesByRoot.has(sc.root)) scopesByRoot.set(sc.root, []); scopesByRoot.get(sc.root).push(sc); }
  const throwingByRoot = new Map();
  for (let i = 0; i < flat.length; i += 1) {
    if (!throwing(flat[i])) continue;
    const r = fnRoot(flat[i]);
    if (!throwingByRoot.has(r)) throwingByRoot.set(r, []);
    throwingByRoot.get(r).push(i);
  }
  for (const c of creates) {
    ctx.tick();
    const root = fnRoot(c.st);
    const mine = scopesByRoot.get(root) || [];
    const prior = mine.filter((sc) => sc.end < c.st.idx);
    if (!prior.length) continue;
    if (ctx.mask[c.st.idx]) continue;
    if (mine.some((sc) => scopeCover(sc, c) !== 'no' && (insideTry(c.st, sc) || sc.start > c.st.idx))) continue;
    const list = throwingByRoot.get(root) || [];
    let lo = 0;
    let hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (list[mid] <= c.st.idx) lo = mid + 1; else hi = mid; }
    if (lo < list.length) {
      out.push({ kind: 'after', line: c.line, callee: c.callee, undo: prior[0].undos[0].callee, tryLine: flat[prior[0].start].line + 1, throwLine: flat[list[lo]].line + 1 });
    }
  }
  return out;
}

/** `await undo().catch(() => {` + an empty body, or the undo inside a try whose catch is empty. */
function emptyCatchHead(st, flat) {
  if (/\.catch\(\s*(?:async\s*)?\([^)]*\)\s*=>\s*$/.test(st.m) && st.kind === 'block') return st.items.length === 0;
  const parent = st.parent;
  if (!parent || parent.m !== 'try') return false;
  const sibs = parent.parent.items;
  const next = sibs[sibs.indexOf(parent) + 1];
  return Boolean(next && /^catch\b/.test(next.m) && Array.isArray(next.items) && next.items.length === 0 && flat.length > 0);
}

// Only an undo that answers a create in the same function counts: tearing down
// a connection (`conn.destroy(err).catch(() => undefined)`, prisma) deletes
// nothing anyone created, so swallowing it orphans nothing.
function swallowedFindings(scopes, flat, creates) {
  const out = [];
  for (const s of scopes) {
    for (const u of s.undos) {
      if (!creates.some((c) => fnRoot(c.st) === s.root && cover(u, c, s.ctx) === 'yes')) continue;
      if (NOOP_CATCH_RE.test(u.st.m) || emptyCatchHead(u.st, flat)) out.push({ kind: 'swallowed', line: u.line, callee: u.callee, undo: u.callee });
    }
  }
  return out;
}

/** The marker of this file's own budget errors (line cap, step cap). Only these carry an authored sentence; any other throw is a diagnostic. */
const SCOPE_BUDGET_CODE = 'GT_SCOPE_BUDGET';
class ScopeBudgetError extends RangeError {
  constructor(message) {
    super(message);
    this.name = 'ScopeBudgetError';
    this.code = SCOPE_BUDGET_CODE;
  }
}

/**
 * @param {string[]} masked lines with strings and comments blanked
 * @param {string[]} raw    the same lines, raw
 * @returns {Array<{kind:'between'|'after'|'swallowed'|'unchecked', line:number, callee:string, undo:string, tryLine?:number, throwLine?:number}>} 1-based.
 *   Throws RangeError when the file is over MAX_LINES (the caller reports NOT CHECKED).
 */
function compensationScopeFindings(masked, raw) {
  if (masked.length > MAX_LINES) throw new ScopeBudgetError(`${masked.length} lines, over the ${MAX_LINES}-line compensation cap`);
  const flat = flatten(buildTree(masked, raw));
  const ctx = { defs: definitions(flat), flat, vars: variables(flat, detectSqlTags(raw.join('\n'))), closures: new Map(), tick: makeBudget(), mask: null };
  const scopes = undoScopes(flat, ctx);
  if (scopes.length === 0) return [];
  // mask[i]: node i sits inside SOME compensating try (one sweep, not a scan per node)
  ctx.mask = new Uint8Array(flat.length);
  for (const sc of scopes) if (sc.tryNode) ctx.mask.fill(1, sc.tryNode.idx + 1, sc.tryNode.last + 1);
  const creates = [];
  for (const n of flat) creates.push(...opsOf(n, ctx.vars).filter((o) => o.op === 'create'));
  const out = [];
  const seen = new Set();
  const push = (f) => { const key = `${f.kind}:${f.line}`; if (!seen.has(key)) { seen.add(key); out.push(f); } };
  for (const s of scopes) betweenFindings(s, creates.filter((c) => fnRoot(c.st) === s.root), scopes, flat).forEach(push);
  [...afterFindings(scopes, creates, flat, ctx), ...hardeningFindings(scopes, flat, ctx)].forEach(push);
  swallowedFindings(scopes, flat, creates).forEach(push);
  return out.sort((a, b) => a.line - b.line);
}

module.exports = { compensationScopeFindings, MAX_LINES, ScopeBudgetError, SCOPE_BUDGET_CODE };
