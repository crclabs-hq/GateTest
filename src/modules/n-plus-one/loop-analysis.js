/**
 * N+1 module, per-loop analysis, paging proof, row-write and poll helpers.
 * Split out of ../n-plus-one.js; behaviour is unchanged.
 */

const { LOOP_REGION_MAX_LINES, LOOP_ASSIGN_MAX, LOOP_REGION_MAX_CHARS, LOOP_SWEEP_MAX, codeOnly, TOKEN_RE, exprIsSafe, bindingNames, ASSIGN_RE, FOR_VAR_RE, PUSH_RE, argsEnd, rhsEnd } = require('./loop-values');
const { balancedEnd, scanMemberOps, enclosingParams } = require('./loop-state');

// ---- The page-advance variable: safe ONLY in a paging position ---------------------------------------
// `skip += 50`, `page++`, `uid++`, `c = c + 1` all advance by arithmetic on themselves. That is a page cursor
// when it sits in `skip`/`offset`/`cursor`/`page`/`after`, a `.skip(…)`/`.offset(…)`, `OFFSET …`, or a comparison on
// the ordering key (`id: { gt: cursor }`, `gt(t.id, cursor)`, `WHERE id > ${cursor}`); the same variable in an
// equality filter (`where: { userId: uid }`, `eq(col, i)`, `= ${i}`) is the id of the row this pass reads: per-item.
// The page SIZE (`take: Math.min(BATCH, MAX - deleted)`, `.limit(n)`, `LIMIT ${n}`) is a paging position too: a count is not a filter.
const PAGING_KEY_RE = /(?<![\w$.])(?:skip|offset|cursor|after|before|page|startAfter|gt|gte|lt|lte|take|limit)\s*:\s*/g;
const PAGING_SHORT_RE = /(?<=[{,]\s*)(?:skip|offset|cursor|after|page)(?=\s*[,}])/g;
const PAGING_CALL_RE = /(?:\.\s*(?:skip|offset|after|cursor|page|startAfter|take|limit)|(?<![\w$.])(?:gt|gte|lt|lte))\s*\(/g;
const PAGING_SQL_RE = /\b(?:OFFSET|LIMIT)\s+(?:\$\{[^}]*\}|[$\w.]+)|[<>]=?\s*\$\{[^}]*\}/gi;
const blank = (text, from, to) => text.slice(0, from) + ' '.repeat(to - from) + text.slice(to);
function blankSqlParams(text) {
  const idx = [...text.matchAll(/(?:\bOFFSET|[<>]=?)\s*\$(\d+)/gi)].map((x) => Number(x[1]) - 1);
  const arr = /,\s*\[/.exec(text);
  if (!idx.length || !arr) return text;
  const open = arr.index + arr[0].length - 1;
  const end = balancedEnd(text, open) - 1;
  let out = text;
  let depth = 0;
  let from = open + 1;
  let n = 0;
  for (let i = open + 1; i <= end; i += 1) {
    if (i < end && '([{'.includes(text[i])) depth += 1;
    else if (i < end && ')]}'.includes(text[i])) depth -= 1;
    else if (i === end || (text[i] === ',' && depth === 0)) {
      if (idx.includes(n)) out = blank(out, from, i);
      n += 1; from = i + 1;
    }
  }
  return out;
}
function withoutPagingPositions(call) {
  let out = blankSqlParams(call);
  for (const re of [PAGING_KEY_RE, PAGING_SHORT_RE, PAGING_CALL_RE, PAGING_SQL_RE]) {
    for (const x of [...out.matchAll(re)]) {
      const from = x.index + x[0].length;
      const open = /\($/.test(x[0]);
      const to = re === PAGING_SQL_RE || re === PAGING_SHORT_RE ? from : open ? balancedEnd(out, from - 1) : rhsEnd(out, from);
      out = blank(out, x.index, to);
    }
  }
  return out;
}
function readsCounterOutsidePaging(call, counters) {
  if (counters.size === 0) return false;
  const toks = codeOnly(withoutPagingPositions(call)).match(TOKEN_RE) || [];
  return toks.some((v, k) => counters.has(v) && toks[k - 1] !== '.' && toks[k - 1] !== '?.' && !(toks[k + 1] === ':' && (toks[k - 1] === '{' || toks[k - 1] === ',')));
}

// Per loop, once: the unsafe-name set, the batch-derived set and the counters.
function analyseLoop(masked, lines, loop, file, queryRes) {
  const a = { capped: false, unsafe: new Set(), seed: new Set(), counters: new Set(), batch: new Set(), assigns: new Map() };
  if (loop.end - loop.headerStart > LOOP_REGION_MAX_LINES) { a.capped = true; return a; }
  const m = masked.slice(loop.headerStart, loop.end + 1).join('\n');
  if (m.length > LOOP_REGION_MAX_CHARS) { a.capped = true; return a; }
  const r = lines.slice(loop.headerStart, loop.end + 1).join('\n');
  const list = [];
  // The text the assignments will be judged over is bounded: past 2x the region size (an assignment whose
  // right-hand side never closes runs to the end of the region, once per assignment) nothing is proven.
  let spent = 0;
  const add = (names, op, from, to) => { spent += (to - from) * names.length; for (const n of names) list.push({ n, op, rhs: r.slice(from, to), rhsM: m.slice(from, to) }); };
  const over = () => list.length > LOOP_ASSIGN_MAX || spent > 2 * LOOP_REGION_MAX_CHARS;
  for (const x of m.matchAll(ASSIGN_RE)) {
    if (over()) { a.capped = true; return a; }
    if (x[2]) {
      add(bindingNames(x[1]), x[2], x.index + x[0].length, rhsEnd(m, x.index + x[0].length));
      // `const { id = users[k].id } = opts`: the default is a value the name can take.
      const at = x.index + x[0].indexOf(x[1]);
      if (/^[{[]/.test(x[1])) {
        for (const d of x[1].matchAll(/([A-Za-z_$][\w$]*)\s*=(?![=>])\s*/g)) {
          const from = at + d.index + d[0].length;
          add([d[1]], '=', from, rhsEnd(m, from));
        }
      }
    } else add([x[3] || x[5]], '++', 0, 0);
  }
  for (const x of m.matchAll(FOR_VAR_RE)) {
    const from = x.index + x[0].length;
    add(bindingNames(x[1]), x[2] === 'of' ? 'of' : 'in', from, rhsEnd(m, from));
  }
  for (const x of m.matchAll(PUSH_RE)) {
    const from = x.index + x[0].length;
    add([x[1]], 'push', from, argsEnd(m, from)); // every argument: `map.set(key, value)`, `q.push(a, b)`
  }
  if (over()) { a.capped = true; return a; }
  for (const e of list) (a.assigns.get(e.n) || a.assigns.set(e.n, []).get(e.n)).push(e);
  const rootOf = (t) => (/^\s*(?:await\s+)?\(?\s*([A-Za-z_$][\w$]*)/.exec(t) || [])[1];
  const queryArgs = (e) => {
    if (!/^\s*\(?\s*await\b/.test(e.rhsM)) return null;
    for (const re of queryRes) {
      if (typeof re === 'function') continue;
      const hit = re.exec(e.rhsM);
      if (!hit) continue;
      const at = hit.index + hit[0].length - 1;
      if (e.rhsM[at] !== '(') return '';
      let depth = 0;
      for (let j = at; j < e.rhsM.length; j += 1) {
        if (e.rhsM[j] === '(') depth += 1; else if (e.rhsM[j] === ')') { depth -= 1; if (depth === 0) return e.rhs.slice(at, j + 1); }
      }
      return e.rhs.slice(at);
    }
    return null;
  };
  const safeValue = (e) => {
    if (e.op === 'in') return false;
    if (e.op === '++') return true;
    if (e.op === 'of') return a.batch.has(rootOf(e.rhsM)) && exprIsSafe(e.rhs, a.unsafe, e.n);
    const args = queryArgs(e);
    return exprIsSafe(args == null ? e.rhs : args, a.unsafe, e.n);
  };
  // Names the loop changes without assigning them (see scanMemberOps); a query result is spared the unknown-call rules.
  const ops = scanMemberOps(m);
  const fetched = new Set([...a.assigns].filter(([, es]) => es.some((e) => queryArgs(e) != null)).map(([n]) => n));
  for (const n of ops.writes) a.seed.add(n);
  for (const n of [...ops.unknown, ...ops.passed]) if (!fetched.has(n)) a.seed.add(n);
  // File-wide: a name the loop reads but never assigns is invariant only if nothing ELSE in the file changes it.
  a.fx = file.index();
  const params = enclosingParams(a.fx, loop);
  for (const n of new Set(m.match(/[A-Za-z_$][\w$]*/g) || [])) {
    if ((a.fx.assigned.has(n) || a.fx.writes.has(n)) && !a.assigns.has(n) && !params.has(n)) a.seed.add(n);
  }
  // Counters: advanced by arithmetic on themselves, or assigned from one (and not from a fetched page).
  const selfRe = (n) => new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*[-+*]`);
  for (const [n, es] of a.assigns) {
    if (es.some((e) => ['+=', '-=', '*=', '/=', '%=', '**=', '++'].includes(e.op) || (e.op === '=' && selfRe(n).test(e.rhsM)))) a.counters.add(n);
  }
  for (let changed = true; changed;) {
    changed = false;
    for (const [n, es] of a.assigns) {
      if (a.counters.has(n)) continue;
      if (es.some((e) => e.op === '=' && queryArgs(e) == null && (codeOnly(e.rhsM).match(TOKEN_RE) || []).some((t) => a.counters.has(t)))) { a.counters.add(n); changed = true; }
    }
  }
  // Optimistic batch guess: every awaited-query result and what is derived from one; then settle.
  const deriveBatch = (seed, excluded) => {
    const out = new Set(seed);
    for (let sweep = 0, changed = true; changed && sweep <= LOOP_SWEEP_MAX; sweep += 1) {
      changed = false;
      for (const [name, es] of a.assigns) {
        if (out.has(name) || excluded.has(name)) continue;
        if (es.some((e) => e.op !== '++' && e.op !== 'in' && (queryArgs(e) != null || out.has(rootOf(e.rhsM))))) { out.add(name); changed = true; }
      }
    }
    return out;
  };
  a.batch = deriveBatch([], a.unsafe);
  for (let outer = 0; outer < 4; outer += 1) {
    a.unsafe = new Set(a.seed);
    for (let sweep = 0, changed = true; changed; sweep += 1) {
      if (sweep > LOOP_SWEEP_MAX) { a.capped = true; a.unsafe = new Set([...a.assigns.keys(), ...a.seed]); a.batch = new Set(); return a; }
      changed = false;
      for (const [name, es] of a.assigns) {
        if (a.unsafe.has(name) || es.every(safeValue)) continue;
        a.unsafe.add(name);
        changed = true;
      }
    }
    const settled = deriveBatch([], a.unsafe);
    const same = settled.size === a.batch.size && [...settled].every((n) => a.batch.has(n));
    a.batch = settled;
    if (same) break;
  }
  return a;
}
// `counters: false` for a retry loop: its counter IS the attempt number, bounded by a literal, so reading it is no per-item value.
function argsAreSafe(a, rawCall, counters = true) {
  return !a.capped && exprIsSafe(rawCall, a.unsafe, null, true) && !(counters && readsCounterOutsidePaging(rawCall, a.counters));
}

// ---- Paging loops --------------------------------------------------------------------------
// A loop with no collection to walk is a PAGING loop only when ALL of these hold for the query:
//   (1) every value it reads is safe (above), and it is not nested in a per-row loop;
//   (2) its page size is a numeric literal above 1, or a loop-invariant identifier whose initialiser in
//       the file is a numeric literal above 1 (`take: one`, `TAKE = 1`, an unknown name prove nothing);
//   (3) the loop ADVANCES what the query reads in `skip`/`offset`/`cursor`/`OFFSET`/`gt:`: by arithmetic on
//       itself (`skip += N`, `page++`, `offset = offset + n`) or from the fetched batch
//       (`cursor = batch[batch.length - 1].id`, `batch.at(-1)`), never `skip = 0` or a per-item `cursor = item.id`;
//   OR the loop ENDS on THIS query's result (`R.length` tested beside a break/return/hasMore, or R in the
//       loop condition).
const CURSOR_EXPR_RES = [
  /\b(?:skip|offset|cursor|after|gt|gte)\s*:\s*([^,}\n]+)/g,
  /\b(?:skip|offset|cursor)\s*(?=[,}])/g,
  /\.(?:skip|offset|after|cursor)\s*\(([^)]*)\)/g,
  /\b(?:gt|gte|lt|lte)\s*\(\s*[^,()]+,\s*([^)]*)\)/g,
  /\bOFFSET\s+\$?\{?([\w$.]+)/g,
];
const PAGE_MARK_RE = /\b(?:take|skip|cursor|limit|offset)\b|\.(?:limit|take|skip|offset)\s*\(|\bLIMIT\b|\bOFFSET\b/;
function pageSizeExprs(call) {
  const out = [];
  for (const m of call.matchAll(/\b(?:take|limit)\s*:\s*([^,}]+)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\.(?:limit|take)\s*\(([^)]*)\)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\bLIMIT\s+(?:\$\{\s*([^}]+?)\s*\}|(\d+))/g)) out.push(m[1] || m[2]);
  return out;
}
function literalAbove1(expr, a, src) {
  const t = expr.trim();
  if (/^\d+$/.test(t)) return Number(t) > 1;
  const min = /^Math\.min\s*\(\s*([^,]+?)\s*(?:,|$)/.exec(t);
  if (min) return literalAbove1(min[1], a, src);
  if (!/^[A-Za-z_$][\w$]*$/.test(t) || a.assigns.has(t) || (a.fx && a.fx.assigned.has(t))) return false;
  const init = new RegExp(`\\b(?:const|let|var)\\s+${t.replace(/\$/g, '\\$')}\\s*(?::[^=]+)?=\\s*(\\d[\\d_]*)\\s*[;,\\n]`).exec(src);
  return Boolean(init) && Number(init[1].replace(/_/g, '')) > 1;
}
function advances(call, a) {
  for (const re of CURSOR_EXPR_RES) {
    for (const m of call.matchAll(re)) {
      const names = (m[1] === undefined ? m[0] : m[1]).match(/[A-Za-z_$][\w$]*/g) || [];
      for (const n of names) {
        const es = a.assigns.get(n);
        if (!es || a.unsafe.has(n)) continue;
        const selfRe = new RegExp(`(?<![\\w$.])${n.replace(/\$/g, '\\$')}\\s*[-+*]`);
        const fromBatch = (e) => a.batch.has((/^\s*(?:await\s+)?\(?\s*([A-Za-z_$][\w$]*)/.exec(e.rhsM) || [])[1]);
        if (es.some((e) => ['+=', '-=', '++'].includes(e.op) || (e.op === '=' && (selfRe.test(e.rhsM) || fromBatch(e))))) return true;
      }
    }
  }
  return false;
}
function endsOnBatch(resultVar, masked, loop) {
  if (!resultVar) return false;
  const body = masked.slice(loop.start, loop.end + 1).join('\n');
  const v = resultVar.replace(/\$/g, '\\$');
  const condition = `${masked[loop.headerStart] || ''}\n${masked[loop.end] || ''}`;
  if (new RegExp(`\\bwhile\\s*\\([^)]*(?<![\\w$.])${v}(?![\\w$])`).test(condition)) return true;
  const tested = new RegExp(`!\\s*${v}\\s*\\??\\.length\\b|(?<![\\w$.])${v}\\s*\\??\\.length\\s*(?:===?|<=?|!==?|>=?)\\s*[\\w$]+`);
  return tested.test(body) && /\b(?:break|return|hasMore)\b/.test(body);
}
function resultVarOf(masked, i) {
  const m = /^\s*(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=]+?)?=\s*await\b/.exec(masked[i] || '');
  return m ? m[1] : null;
}
function setBasedBatchArg(call) {
  const out = [];
  for (const m of call.matchAll(/\b(?:in|notIn)\s*:\s*([A-Za-z_$][\w$]*)/g)) out.push(m[1]);
  for (const m of call.matchAll(/\b(?:inArray|whereIn)\s*\(\s*[^,()]+,\s*([A-Za-z_$][\w$]*)/g)) out.push(m[1]);
  return out;
}
// Poll loops and parent walks must not TAKE an element per pass.
const TAKES_ELEMENT_RE = /\.(?:shift|pop|splice|dequeue|next)\s*\(|\.at\s*\((?!\s*-1\s*\))|[\w$)\]]\s*\[(?=\s*[^\]\s])(?!\s*\d+\s*\])(?![^\]]*\.length\s*-\s*1\s*\])/;

// Identifiers a loop binds per iteration: `for (const [a, b] of …)`,
// `.map(async (x, i) =>`, `.forEach(x =>`, `function (x)`.
function loopVars(header) {
  const names = [];
  const forOf = /\bfor\s*(?:await\s*)?\(\s*(?:const|let|var)\s+([^;]*?)\s+(?:of|in)\s/.exec(header);
  const cb = /\.(?:map|forEach|filter|reduce|some|every|flatMap)\s*\(\s*(?:async\s*)?(?:function\s*[\w$]*\s*)?(?:\(([^)]*)\)|([A-Za-z_$][\w$]*))\s*(?:=>|\{)/.exec(header);
  const counter = /\bfor\s*\(\s*(?:let|var)\s+([\w$]+)\s*=/.exec(header);
  for (const src of [forOf && forOf[1], cb && (cb[1] || cb[2]), counter && counter[1]]) {
    if (src) names.push(...(src.match(/[A-Za-z_$][\w$]*/g) || []));
  }
  return names;
}
// `{ … }` after `key:` in a call's text, balanced; '' when absent.
function blockAfter(text, key) {
  const m = new RegExp(`\\b${key}\\s*:\\s*\\{`).exec(text);
  if (!m) return '';
  let depth = 0;
  for (let at = m.index + m[0].length - 1; at < text.length; at += 1) {
    if (text[at] === '{') depth += 1;
    else if (text[at] === '}') { depth -= 1; if (depth === 0) return text.slice(m.index, at + 1); }
  }
  return text.slice(m.index);
}
// A per-row `update` / `upsert` whose written values come FROM the row (the
// loop variable is named inside `data:` / `update:`) cannot be one statement:
// there is no `updateMany` for N different values. Constant data stays blocking
// (`data: { done: true }` over ids is exactly the `updateMany` fix).
function writesRowData(callSrc, vars) {
  if (!vars.length) return false;
  // A `where` that itself runs a query (`where: { id: await prisma… }`) is a second per-row query.
  if (/\b(?:prisma|db|knex|await)\b|\.(?:find\w*|select|query|count)\s*\(/.test(blockAfter(callSrc, 'where'))) return false;
  // Only VALUES count. `data: { done: true, r: 1 }` names `r` as a KEY: that is constant data.
  const written = `${blockAfter(callSrc, 'data')} ${blockAfter(callSrc, 'update')} ${blockAfter(callSrc, 'create')}`;
  // A value that itself runs a query (`data: { n: await prisma.x.count(…) }`) is a second per-row query.
  if (/\b(?:prisma|db|knex|await)\b|\.(?:find\w*|select|query|count)\s*\(/.test(codeOnly(written))) return false;
  const toks = codeOnly(written).match(TOKEN_RE) || [];
  return toks.some((t, k) => vars.includes(t) && toks[k - 1] !== '.' && toks[k - 1] !== '?.' && !(toks[k + 1] === ':' && (toks[k - 1] === '{' || toks[k - 1] === ',')));
}

// GT-F.263 / KI 201: query inside a per-iteration transaction callback opened in the loop.
const PER_ITER_TX_RE = /(?:\.\s*\$?transaction|\bwith(?:Account|Tenant|Org|User)?(?:Transaction|Tx))\s*\(/;
function isIsolatedTransactionLoop(masked, loop, lineIdx) {
  if (!loop || lineIdx <= loop.start) return false;
  for (let l = Math.max(loop.start + 1, lineIdx - 40); l <= lineIdx; l += 1) {
    const m = PER_ITER_TX_RE.exec(masked[l] || '');
    if (!m) continue;
    let depth = 0; let opened = false;
    for (let k = l; k <= Math.min(loop.end, l + 80); k += 1) {
      const txt = masked[k] || '';
      for (let c = k === l ? m.index + m[0].length - 1 : 0; c < txt.length; c += 1) {
        if (txt[c] === '(') { depth += 1; opened = true; }
        else if (txt[c] === ')' && --depth === 0 && opened) { if (k >= lineIdx) return true; k = loop.end + 1; break; }
      }
    }
  }
  return false;
}

module.exports = { blank, analyseLoop, argsAreSafe, PAGE_MARK_RE, pageSizeExprs, literalAbove1, advances, endsOnBatch, resultVarOf, setBasedBatchArg, TAKES_ELEMENT_RE, loopVars, writesRowData, isIsolatedTransactionLoop };
