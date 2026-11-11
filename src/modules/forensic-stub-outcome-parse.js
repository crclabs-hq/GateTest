'use strict';
/**
 * Text-structural parsing helpers for forensic-stub-outcome.js (no parser, so
 * TypeScript reads like JavaScript): function ranges, command calls with their
 * argv tokens, statement ends, whether a call's value is thrown away.
 */

const { matchClose } = require('./forensic-stub-scan');

const BINARIES = new Set(['systemctl', 'kill', 'pkill', 'docker', 'kubectl', 'rm', 'umount', 'launchctl', 'pm2']);
const READ_VERBS = new Set(['is-active', 'status', 'show', 'ps', 'inspect', 'ls', 'list', 'test', 'pgrep', 'is-enabled']);

function lineBounds(src, i) {
  return [src.lastIndexOf('\n', i - 1) + 1, (src.indexOf('\n', i) + 1 || src.length + 1) - 1];
}

/** Every function-like range: { name, async, start, end } (offsets of the body). */
function extractFunctions(m) {
  const fns = [];
  const decl = /(?:\basync\s+)?\bfunction\s*\*?\s*([A-Za-z_$][\w$]*)?\s*(?:<[^>(]*>)?\s*\(/g;
  let r;
  while ((r = decl.exec(m)) !== null) {
    const close = matchClose(m, r.index + r[0].length - 1);
    const open = close < 0 ? -1 : m.indexOf('{', close);
    const end = open < 0 ? -1 : matchClose(m, open);
    if (end > 0) fns.push({ name: r[1] || null, start: open + 1, end });
  }
  const arrow = /=>/g;
  while ((r = arrow.exec(m)) !== null) {
    const fn = arrowAt(m, r.index);
    if (fn) fns.push(fn);
  }
  return fns;
}

function arrowAt(m, at) {
  let i = at - 1;
  while (i >= 0 && /\s/.test(m[i])) i -= 1;
  while (i >= 0 && m[i] !== ')' && /[\w$:<>[\],|. ]/.test(m[i]) && m[i] !== '(') i -= 1; // TS return type
  let open = i;
  if (m[i] === ')') {
    let d = 0;
    for (; open >= 0; open -= 1) { if (m[open] === ')') d += 1; else if (m[open] === '(') { d -= 1; if (d === 0) break; } }
  } else open = at;
  const head = m.slice(Math.max(0, open - 160), open);
  const named = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]*)?=\s*(?:async\s+)?$/.exec(head);
  let b = at + 2;
  while (b < m.length && /\s/.test(m[b])) b += 1;
  if (m[b] === '{') { const e = matchClose(m, b); return e < 0 ? null : { name: named && named[1], start: b + 1, end: e }; }
  let end = b; let d = 0;
  for (; end < m.length; end += 1) {
    const c = m[end];
    if ('([{'.includes(c)) d += 1;
    else if (')]}'.includes(c)) { if (d === 0) break; d -= 1; } else if (d === 0 && (c === ';' || c === ',')) break;
  }
  return { name: named && named[1], start: b, end, expr: true };
}

function innermost(fns, off) {
  let best = null;
  for (const f of fns) if (f.start <= off && off < f.end && (!best || f.end - f.start < best.end - best.start)) best = f;
  return best;
}

/** Tokens of the strings in an argument list: ["systemctl","stop","--no-block","u"]. */
function argvTokens(raw) {
  const cut = raw.search(/=>|\bfunction\b/);
  if (cut >= 0) raw = raw.slice(0, cut);
  const out = [];
  const re = /(["'`])((?:\\.|(?!\1)[^\\])*)\1/g;
  let r;
  while ((r = re.exec(raw)) !== null && out.length < 12) out.push(...r[2].split(/[\s,]+/).filter(Boolean));
  return out;
}

const VERB_TABLE = {
  systemctl: new Set(['stop', 'start', 'restart', 'kill', 'disable', 'enable']),
  docker: new Set(['stop', 'rm', 'kill']), kubectl: new Set(['delete']), pm2: new Set(['stop', 'delete']),
};

function effectVerb(tokens) {
  const t = tokens[0] === 'sudo' ? tokens.slice(1) : tokens;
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

/** Calls whose argv names a command: { start, open, close, callee, tokens }. */
function findCommandCalls(raw, m) {
  const out = [];
  const re = /([A-Za-z_$][\w$.]*)\s*(?:<[^>()]*>)?\(|(\$)`/g;
  let r;
  while ((r = re.exec(m)) !== null) {
    if (r[2]) {
      const e = raw.indexOf('`', r.index + 2);
      if (e > 0) out.push({ start: r.index, close: e, callee: '$', tokens: argvTokens(raw.slice(r.index + 1, e + 1)) });
      continue;
    }
    const open = r.index + r[0].length - 1;
    const close = matchClose(m, open);
    if (close < 0 || /^(?:if|for|while|switch|catch|function|return)$/.test(r[1])) continue;
    out.push({ start: r.index, open, close, callee: r[1], tokens: argvTokens(raw.slice(open, close + 1)) });
  }
  return out;
}

/** End of the statement that starts at `from` (depth-0 `;`, or a newline not followed by `.`). */
function stmtEnd(m, from, limit) {
  let d = 0;
  for (let i = from; i < limit; i += 1) {
    const c = m[i];
    if ('([{'.includes(c)) d += 1;
    else if (')]}'.includes(c)) { if (d === 0) return i; d -= 1; } else if (d === 0 && c === ';') return i + 1;
    else if (d === 0 && c === '\n' && !/^\s*[.?]/.test(m.slice(i + 1, i + 40))) return i;
  }
  return limit;
}

/** The unmatched opener before `pos` ('(' '[' '{' or null), stopping at `floor`. */
function openerBefore(m, pos, floor) {
  let d = 0;
  for (let i = pos - 1; i >= floor; i -= 1) {
    const c = m[i];
    if (')]}'.includes(c)) d += 1;
    else if ('([{'.includes(c)) { if (d === 0) return { c, at: i }; d -= 1; }
  }
  return null;
}

/** Is the value of the call at `start` (callee start) thrown away? `name` is the variable it lands in. */
function isDiscarded(m, start, fn) {
  if (fn.expr && start === fn.start) return false;
  const op = openerBefore(m, start, fn.start);
  if (op && op.c !== '{') return false;
  const [ls] = lineBounds(m, start);
  let prefix = m.slice(Math.max(ls, op ? op.at + 1 : fn.start), start);
  prefix = prefix.slice(Math.max(prefix.lastIndexOf(';'), prefix.lastIndexOf('}')) + 1);
  if (/^\s*(?:(?:await|void)\s+)*$/.test(prefix)) {
    const before = m.slice(Math.max(fn.start, start - 120), ls).trimEnd();
    return !/(?:=|\(|,|\?|:|&&|\|\||=>|\breturn|\bawait)$/.test(before) || !prefix.trim() && before === '';
  }
  const asg = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)[^=;]*=\s*(?:await\s+)?$/.exec(prefix);
  if (!asg) return false;
  return !new RegExp(`(?<![\\w$.])${asg[1].replace(/\$/g, '\\$')}(?![\\w$])`).test(m.slice(start + 1, fn.end));
}

module.exports = {
  lineBounds, extractFunctions, innermost, effectVerb, isReadVerb, findCommandCalls, stmtEnd, openerBefore, isDiscarded,
};
