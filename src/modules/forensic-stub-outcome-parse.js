'use strict';
/**
 * Text-structural parsing for forensic-stub-outcome.js (no parser, so
 * TypeScript reads like JavaScript). One linear pass builds the bracket table
 * (`pairs`: opener to closer and back; `encl`: innermost open bracket of every
 * offset); everything else is a bounded look at that table, so a pathological
 * file costs time proportional to its size, never its square.
 */

const KEYWORDS = new Set([
  'if', 'for', 'while', 'switch', 'catch', 'function', 'return', 'typeof', 'new', 'await', 'async', 'with',
  'else', 'do', 'try', 'super', 'import', 'void', 'delete', 'throw', 'case', 'in', 'of', 'yield', 'get', 'set',
]);
const MODIFIERS = /(?:^|[\s;{},)])(?:async|static|public|private|protected|readonly|override|abstract|declare)\s+$/;
const LOOK = 200;
const OPEN_OF = { 41: 40, 93: 91, 125: 123 };

const isIdStart = (c) => (c >= 65 && c <= 90) || (c >= 97 && c <= 122) || c === 95 || c === 36;
const isIdChar = (c) => isIdStart(c) || (c >= 48 && c <= 57);
const isWs = (c) => c === 32 || c === 9 || c === 10 || c === 13;

function buildStructure(m) {
  const n = m.length;
  const pairs = new Int32Array(n).fill(-1);
  const encl = new Int32Array(n).fill(-1);
  const stack = [];
  for (let i = 0; i < n; i += 1) {
    const c = m.charCodeAt(i);
    encl[i] = stack.length ? stack[stack.length - 1] : -1;
    if (c === 40 || c === 91 || c === 123) stack.push(i);
    else if ((c === 41 || c === 93 || c === 125) && stack.length && m.charCodeAt(stack[stack.length - 1]) === OPEN_OF[c]) {
      const top = stack.pop();
      pairs[top] = i; pairs[i] = top;
      encl[i] = stack.length ? stack[stack.length - 1] : -1;
    }
  }
  return { pairs, encl, unmatched: stack.length > 0 };
}

function lineBounds(src, i) {
  let a = i; const lo = Math.max(0, i - 600);
  while (a > lo && src.charCodeAt(a - 1) !== 10) a -= 1;
  let b = i; const hi = Math.min(src.length, i + 600);
  while (b < hi && src.charCodeAt(b) !== 10) b += 1;
  return [a, b];
}

function skipWs(m, i, cap = 40) {
  let k = i; const end = Math.min(m.length, i + cap);
  while (k < end && isWs(m.charCodeAt(k))) k += 1;
  return k;
}

/** Every `ident(`, `a.b(` and `$\`` token: { start, open, close, callee, tagged? }; also `function` keyword offsets. */
function scanTokens(raw, m, S) {
  const calls = []; const fnKw = []; const n = m.length;
  let i = 0;
  while (i < n) {
    if (!isIdStart(m.charCodeAt(i))) { i += 1; continue; }
    let j = i + 1;
    for (;;) {
      while (j < n && isIdChar(m.charCodeAt(j))) j += 1;
      if (m.charCodeAt(j) === 46 && isIdStart(m.charCodeAt(j + 1))) j += 2; else break;
    }
    const callee = m.slice(i, j);
    if (callee === 'function') fnKw.push(i);
    let k = skipWs(m, j, 8);
    if (m[k] === '<') {
      const gt = m.slice(k, k + 60).indexOf('>');
      if (gt > 0 && !/[()';]/.test(m.slice(k, k + gt))) k = skipWs(m, k + gt + 1, 8);
    }
    if (m[k] === '(') calls.push({ start: i, open: k, close: S.pairs[k], callee });
    else if (m[k] === '`' && callee.endsWith('$')) calls.push({ start: i, open: k, close: raw.indexOf('`', k + 1), callee, tagged: true });
    i = j;
  }
  return { calls, fnKw };
}

const NAME_EQ = /(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*(?::[^=;]{0,80})?=\s*(?:async\s+)?$/;
const NAME_COLON = /([A-Za-z_$][\w$]*)\s*:\s*(?:async\s+)?$/;

function nameBefore(m, at) {
  const head = m.slice(Math.max(0, at - 160), at);
  const r = NAME_EQ.exec(head) || NAME_COLON.exec(head);
  return r ? r[1] : null;
}

function bodyAfterParams(m, S, close) {
  if (close < 0) return null;
  let q = skipWs(m, close + 1);
  if (m[q] === ':') {
    const stop = Math.min(m.length, q + LOOK);
    for (q += 1; q < stop && m[q] !== '{' && m[q] !== ';'; q += 1);
  }
  return m[q] === '{' && S.pairs[q] > 0 ? { start: q + 1, end: S.pairs[q] } : null;
}

function declaredFunction(m, S, kw) {
  let k = skipWs(m, kw + 8);
  if (m[k] === '*') k = skipWs(m, k + 1);
  let name = null;
  if (isIdStart(m.charCodeAt(k))) { let e = k + 1; while (isIdChar(m.charCodeAt(e))) e += 1; name = m.slice(k, e); k = skipWs(m, e); }
  if (m[k] === '<') { const gt = m.slice(k, k + 200).indexOf('>'); if (gt < 0) return null; k = skipWs(m, k + gt + 1); }
  if (m[k] !== '(') return null;
  const body = bodyAfterParams(m, S, S.pairs[k]);
  if (!body) return null;
  return { name: name || nameBefore(m, kw), kind: 'function', po: k, ...body };
}

function methodFrom(m, S, call) {
  if (call.callee.includes('.') || KEYWORDS.has(call.callee) || call.tagged) return null;
  const body = bodyAfterParams(m, S, call.close);
  if (!body) return null;
  const head = m.slice(Math.max(0, call.start - 60), call.start);
  const t = head.replace(MODIFIERS, ' ').replace(MODIFIERS, ' ').replace(MODIFIERS, ' ').trimEnd();
  if (/\b(?:get|set)$/.test(t)) return null;
  const prev = t.slice(-1);
  if (t !== '' && !'{};,)*'.includes(prev)) return null;
  return { name: call.callee, kind: 'method', po: call.open, ...body };
}

function arrowAt(m, S, at) {
  let i = at - 1;
  for (let c = 0; c < 100 && i > 0 && m[i] !== ')' && /[\s\w$:<>[\],|.'"]/.test(m[i]); c += 1) i -= 1; // TS return type
  let open;
  if (m[i] === ')') open = S.pairs[i];
  else { i = at - 1; while (i >= 0 && isWs(m.charCodeAt(i))) i -= 1; open = i; while (open > 0 && isIdChar(m.charCodeAt(open - 1))) open -= 1; if (!isIdChar(m.charCodeAt(i))) return null; }
  if (open < 0) return null;
  const name = nameBefore(m, open) || (/\basync\s*$/.test(m.slice(Math.max(0, open - 10), open)) ? nameBefore(m, open - 6) : null);
  const b = skipWs(m, at + 2);
  if (m[b] === '{') return S.pairs[b] > 0 ? { name, kind: 'arrow', po: open, start: b + 1, end: S.pairs[b] } : null;
  const cap = Math.min(m.length, b + 500);
  const level = S.encl[b];
  let end = b;
  while (end < cap && S.encl[end] === level && m[end] !== ';' && m[end] !== ',') end += 1;
  return { name, kind: 'arrow', po: open, start: b, end, expr: true };
}

function extractFunctions(m, S, tokens) {
  const fns = [];
  for (const kw of tokens.fnKw) { const f = declaredFunction(m, S, kw); if (f) fns.push(f); }
  for (const c of tokens.calls) { const f = methodFrom(m, S, c); if (f) fns.push(f); }
  for (let at = m.indexOf('=>'); at >= 0; at = m.indexOf('=>', at + 2)) { const f = arrowAt(m, S, at); if (f) fns.push(f); }
  fns.sort((a, b) => a.start - b.start || b.end - a.end);
  const stack = [];
  for (const f of fns) {
    while (stack.length && stack[stack.length - 1].end <= f.start) stack.pop();
    f.parent = stack[stack.length - 1] || null;
    stack.push(f);
  }
  return fns;
}

function innermost(fns, off) {
  let lo = 0; let hi = fns.length - 1; let best = -1;
  while (lo <= hi) { const mid = (lo + hi) >> 1; if (fns[mid].start <= off) { best = mid; lo = mid + 1; } else hi = mid - 1; }
  let f = best >= 0 ? fns[best] : null;
  while (f && off >= f.end) f = f.parent;
  return f;
}

/** End of the statement that starts at `from` (depth-0 `;`, or a newline not followed by `.`), bounded. */
function stmtEnd(m, S, from, limit) {
  const level = S.encl[from];
  const cap = Math.min(limit, from + 4000);
  for (let i = from; i < cap; i += 1) {
    if (S.encl[i] !== level) { if (S.encl[i] < level) return i; continue; }
    const c = m[i];
    if (c === ';') return i + 1;
    if (c === '\n' && !/^\s*[.?]/.test(m.slice(i + 1, i + 40))) return i;
  }
  return cap;
}

function argvTokens(raw) {
  const cut = raw.search(/=>|\bfunction\b/);
  const s = cut >= 0 ? raw.slice(0, cut) : raw;
  const out = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let r;
  while ((r = re.exec(s)) !== null && out.length < 12) out.push(...r[2].split(/[\s,]+/).filter(Boolean));
  return out;
}

const BINARIES = new Set(['systemctl', 'kill', 'pkill', 'docker', 'kubectl', 'rm', 'umount', 'launchctl', 'pm2']);
const READ_VERBS = new Set(['is-active', 'status', 'show', 'ps', 'inspect', 'ls', 'list', 'test', 'pgrep', 'is-enabled']);
const VERB_TABLE = {
  systemctl: new Set(['stop', 'start', 'restart', 'kill', 'disable', 'enable']),
  docker: new Set(['stop', 'rm', 'kill']), kubectl: new Set(['delete']), pm2: new Set(['stop', 'delete']),
};

function effectVerb(tokens) {
  let t = tokens[0] === 'sudo' ? tokens.slice(1) : tokens;
  if (/^(?:sh|bash|zsh)$/.test(t[0]) && t[1] === '-c') t = t.slice(2);
  const bin = (t[0] || '').split('/').pop();
  if (!BINARIES.has(bin) || (bin === 'kill' && t[1] === '-0')) return null;
  if (!VERB_TABLE[bin]) return bin;
  const verb = t.slice(1, 6).find((x) => VERB_TABLE[bin].has(x));
  return verb ? `${bin} ${verb}` : null;
}

function isReadVerb(tokens) {
  const t = tokens[0] === 'sudo' ? tokens.slice(1) : tokens;
  const bin = (t[0] || '').split('/').pop();
  return READ_VERBS.has(bin) || t.slice(1, 5).some((x) => READ_VERBS.has(x)) || (bin === 'kill' && t[1] === '-0');
}


/** The Promise.all/allSettled/race call whose array literal directly holds the call at `start`, or null. */
function promiseAllOf(ctx, start) {
  const { m, S } = ctx;
  const br = S.encl[start];
  const paren = br >= 0 && m[br] === '[' ? S.encl[br] : -1;
  if (paren < 0 || m[paren] !== '(' || S.pairs[paren] < 0) return null;
  const ss = Math.max(0, paren - 40);
  const r = /Promise\s*\.\s*(all|allSettled|race)\s*$/.exec(m.slice(ss, paren));
  return r ? { start: ss + r.index, close: S.pairs[paren], kind: r[1] } : null;
}

function isDiscarded(ctx, call, fn) {
  const { m, S } = ctx;
  const start = call.start;
  const op = S.encl[start];
  if (op >= 0 && m[op] === '[') { const pa = promiseAllOf(ctx, start); return pa ? isDiscarded(ctx, pa, fn) : false; }
  if (fn.expr || op < 0 || m[op] !== '{') return false;
  const [ls] = lineBounds(m, start);
  let prefix = m.slice(Math.max(ls, op + 1), start);
  prefix = prefix.slice(Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('}')) + 1);
  if (call.close > 0 && /^\s*\??\.(?!catch\b|then\b|finally\b|nothrow\b|quiet\b|timeout\b|verbose\b|cwd\b|env\b)[A-Za-z_$]/.test(m.slice(call.close + 1, call.close + 40))) return false;
  if (/^\s*(?:(?:await|void)\s+)*$/.test(prefix)) {
    const before = ls > op + 1 ? m.slice(Math.max(op + 1, ls - 120), ls).trimEnd() : '';
    return !/(?:=|\(|,|\?|:|&&|\|\||=>|\breturn|\bawait)$/.test(before);
  }
  const asg = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)[^=;]*=\s*(?:await\s+)?$/.exec(prefix);
  if (!asg) return false;
  if (!fn.idCounts) {
    fn.idCounts = new Map();
    const body = m.slice(fn.start, fn.end);
    ctx.budget.n -= body.length;
    for (const w of body.match(/[A-Za-z_$][\w$]*/g) || []) fn.idCounts.set(w, (fn.idCounts.get(w) || 0) + 1);
  }
  return (fn.idCounts.get(asg[1]) || 0) <= 1; // declared and never mentioned again
}

module.exports = {
  isDiscarded, promiseAllOf,
  buildStructure, lineBounds, skipWs, scanTokens, extractFunctions, innermost, stmtEnd, argvTokens, effectVerb, isReadVerb, LOOK,
};
