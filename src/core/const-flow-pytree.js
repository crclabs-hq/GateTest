'use strict';
/**
 * Statement tree of a Python source for the constant-flow walker
 * (src/core/const-flow-python.js). Built from the MASKED text (strings and
 * comments blanked, same offsets, src/core/source-strip.js), so brackets and
 * colons inside literals never steer the structure; the RAW text of the same
 * span, comment-free, is what the expression parser reads.
 *
 * Node: { kind, lo, hi, hdrHi, m, r, body, branches, cases, indent }
 *   kind  simple | if | match | try | for | while | with | def | class | other
 *   lo..hi     physical lines (0-based) the statement and its body span
 *   hdrHi      last physical line of the header (or the whole simple statement)
 *   m / r      masked / raw logical header text (continuations joined)
 *   body       child nodes; if: branches [{ kw, cond, body }]; match: cases;
 *              try: clauses [{ kw, body }]
 */

const COMPOUND = new Set(['if', 'elif', 'else', 'match', 'case', 'for', 'while', 'try', 'except', 'finally', 'with', 'def', 'class', 'async']);

/** Index of the first depth-0 `:` in `m`, or -1. */
function topColon(m) {
  let depth = 0;
  for (let i = 0; i < m.length; i += 1) {
    const ch = m[i];
    if ('([{'.includes(ch)) depth += 1;
    else if (')]}'.includes(ch)) depth -= 1;
    else if (ch === ':' && depth === 0 && m[i + 1] !== '=') return i;
  }
  return -1;
}

function logicalLines(masked, raw) {
  const out = [];
  for (let i = 0; i < masked.length;) {
    if (!masked[i].trim()) { i += 1; continue; }
    const indent = /^[\t ]*/.exec(masked[i])[0].length;
    let m = '';
    let r = '';
    let depth = 0;
    let j = i;
    for (; j < masked.length; j += 1) {
      let ml = masked[j];
      let rl = raw[j] || '';
      const hash = ml.length ? [...ml].findIndex((c, k) => c === ' ' && rl[k] === '#' && !ml.slice(k).trim()) : -1;
      if (hash >= 0) { ml = ml.slice(0, hash); rl = rl.slice(0, hash); }
      m += `${m ? ' ' : ''}${ml.trim()}`;
      r += `${r ? ' ' : ''}${rl.trim()}`;
      for (const ch of ml) { if ('([{'.includes(ch)) depth += 1; else if (')]}'.includes(ch)) depth -= 1; }
      const cont = /\\$/.test(ml);
      if (depth <= 0 && !cont) break;
      if (cont) { m = m.replace(/\\$/, ''); r = r.replace(/\\$/, ''); }
    }
    out.push({ lo: i, hi: Math.min(j, masked.length - 1), indent, m, r });
    i = j + 1;
  }
  return out;
}

const firstWord = (m) => (/^(?:async\s+)?([A-Za-z_]\w*)/.exec(m) || [])[1] || '';

function simpleNodes(text, line) {
  return [{ kind: 'simple', lo: line.lo, hi: line.hi, hdrHi: line.hi, m: text.m, r: text.r, body: [], indent: line.indent + 1 }];
}

function parseBlock(lines, from, indent) {
  const nodes = [];
  let i = from;
  while (i < lines.length && lines[i].indent >= indent) {
    const ln = lines[i];
    if (ln.indent > indent) { i += 1; continue; }
    const kw = firstWord(ln.m);
    const colon = COMPOUND.has(kw) ? topColon(ln.m) : -1;
    if (colon < 0) { nodes.push({ kind: 'simple', lo: ln.lo, hi: ln.hi, hdrHi: ln.hi, m: ln.m, r: ln.r, body: [], indent: ln.indent, kw }); i += 1; continue; }
    const head = { m: ln.m.slice(0, colon).trim(), r: ln.r.slice(0, colon).trim() };
    const tail = { m: ln.m.slice(colon + 1).trim(), r: ln.r.slice(colon + 1).trim() };
    let body = tail.m ? simpleNodes(tail, ln) : [];
    let j = i + 1;
    if (!tail.m) {
      const childIndent = j < lines.length ? lines[j].indent : indent;
      if (childIndent > indent) {
        body = parseBlock(lines, j, childIndent);
        while (j < lines.length && lines[j].indent > indent) j += 1;
      }
    } else while (j < lines.length && lines[j].indent > indent) j += 1;
    const last = j > i + 1 ? lines[j - 1].hi : ln.hi;
    nodes.push({ kind: kw, lo: ln.lo, hi: last, hdrHi: ln.hi, m: head.m, r: head.r, body, indent: ln.indent, kw });
    i = j;
  }
  return nodes;
}

/** Chain `elif`/`else`/`except`/`finally` siblings onto their `if`/`try`; a `match` keeps its `case` children. */
function link(nodes) {
  const out = [];
  for (const n of nodes) {
    n.body = link(n.body);
    const prev = out[out.length - 1];
    if ((n.kw === 'elif' || n.kw === 'else') && prev && prev.kind === 'if') {
      prev.branches.push({ kw: n.kw, cond: n.kw === 'elif' ? n.r.replace(/^elif\s+/, '') : null, body: n.body });
      prev.hi = Math.max(prev.hi, n.hi);
    } else if ((n.kw === 'else' || n.kw === 'except' || n.kw === 'finally') && prev && prev.kind === 'try') {
      prev.clauses.push({ kw: n.kw, body: n.body });
      prev.hi = Math.max(prev.hi, n.hi);
    } else if ((n.kw === 'else') && prev && (prev.kind === 'for' || prev.kind === 'while')) {
      prev.body = prev.body.concat(n.body);
      prev.hi = Math.max(prev.hi, n.hi);
    } else {
      if (n.kind === 'if') n.branches = [{ kw: 'if', cond: n.r.replace(/^if\s+/, ''), body: n.body }];
      if (n.kind === 'try') n.clauses = [{ kw: 'try', body: n.body }];
      if (n.kind === 'async') n.kind = n.r.split(/\s+/)[1] || 'other';
      out.push(n);
    }
  }
  return out;
}

/** The statement tree of a whole source: { nodes, forced } (forced = names declared global/nonlocal). */
function buildTree(maskedLines, rawLines) {
  const lines = logicalLines(maskedLines, rawLines);
  const forced = new Set();
  for (const ln of lines) {
    const g = /^(?:global|nonlocal)\s+(.+)$/.exec(ln.m);
    if (g) g[1].split(',').forEach((x) => forced.add(x.trim()));
  }
  const nodes = link(parseBlock(lines, 0, lines.length ? lines[0].indent : 0));
  return { nodes, forced };
}

module.exports = { buildTree, topColon };
