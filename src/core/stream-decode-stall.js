'use strict';
/**
 * Stream decoded and split in one synchronous step — the event-loop stall.
 *
 * Reported by the Gluecron session from Gluecron #7740 (a measured 364 ms
 * stall): an async function on a server reads a WHOLE child-process or HTTP
 * stream into memory (`Buffer.concat(chunks).toString()`, `await
 * new Response(proc.stdout).text()`, `await res.text()`), then splits the
 * string on newlines and walks every line in ONE synchronous step. With no
 * byte cap, tens of MiB and millions of objects stop every other request.
 *
 * This file is the analysis (pure: text in, hits out). The module that owns
 * the rule (`asyncIteration`) supplies the masked source, the file set and
 * the route grammar; nothing here walks the disk or re-derives "is this a
 * handler" / "is this a test" (route-grammar.js, test-paths.js).
 *
 * A hit needs ALL of: a producer of the whole string from an external stream
 * in one function (fn-local, masked text), no byte cap of 1 MiB or less, a
 * newline split of that string (directly, or one call level into a callee
 * the import graph resolves) whose pieces are walked. An unresolvable cap
 * value or callee is "not checked", never a hit.
 */
const path = require('path');
const fs = require('fs');
const { resolveImport, buildImportGraph } = require('./import-graph');
const { hasRouteHandler } = require('./route-grammar');
const { tsEquivalents } = require('./module-resolution');

const MIB = 1024 * 1024;
const WORD = /[\w$]/;
const CONTROL = /\b(?:if|for|for\s+await|while|switch|catch|with)\s*$/;
const NEWLINE_ARG = /^\s*(?:(['"`])(?:\\r)?\\n\1|\/(?:\\r\?)?\\n\/)/;
const ABORT = /\b(?:break|throw|return|cancel|kill|abort|destroy)\b|\.slice\s*\(|\.subarray\s*\(/;
const STREAM_EVIDENCE = /\b(?:Bun\.spawn|spawn|fetch)\s*\(|\.stdout\b|\.stderr\b|\.body\b|\bfor\s+await\b|\.getReader\s*\(|\b(?:req|request)\s*\.(?:text|arrayBuffer)\s*\(/;
// A producer written straight into the split: `Buffer.concat(chunks).toString().split(..)`,
// `(await new Response(proc.stdout).text()).split(..)`, `(await upstream.text()).split(..)`.
const INLINE_PRODUCER = /^\(?\s*(?:await\s+)?(?:Buffer\s*\.\s*concat\s*\([^)]*\)\s*\.\s*toString\s*\([^)]*\)|new\s+Response\s*\(\s*[\w$.\s]*(?:stdout|stderr|body)[^)]*\)\s*\.\s*text\s*\(\s*\)|(?:req|request|upstream|resp)\s*\.\s*text\s*\(\s*\))\s*\)?$/;
const WALKERS = 'map|forEach|reduce|flatMap|some|every';

/** Index of the bracket matching the one at `i` in `m`, or -1. */
function matchClose(m, i) {
  const open = m[i];
  const close = { '(': ')', '{': '}', '[': ']' }[open];
  let d = 0;
  for (let k = i; k < m.length; k += 1) {
    if (m[k] === open) d += 1;
    else if (m[k] === close && --d === 0) return k;
  }
  return -1;
}

function matchOpenBack(m, i) {
  const close = m[i];
  const open = { ')': '(', '}': '{', ']': '[' }[close];
  let d = 0;
  for (let k = i; k >= 0; k -= 1) {
    if (m[k] === close) d += 1;
    else if (m[k] === open && --d === 0) return k;
  }
  return -1;
}

/** The function body ({ start, end } of its braces) that encloses `idx`, or null. */
function enclosingFunction(m, idx) {
  let depth = 0;
  for (let i = idx; i >= 0; i -= 1) {
    if (m[i] === '}') depth += 1;
    else if (m[i] === '{') {
      if (depth > 0) { depth -= 1; continue; }
      let head = m.slice(Math.max(0, i - 400), i).replace(/\)\s*:\s*[^{}()=;]*$/, ')');
      head = head.replace(/\s+$/, '');
      let isFn = false;
      if (/=>$/.test(head)) isFn = true;
      else if (head.endsWith(')')) {
        const open = matchOpenBack(head, head.length - 1);
        isFn = open >= 0 && !CONTROL.test(head.slice(0, open).replace(/\s+$/, ''));
      }
      if (isFn) { const end = matchClose(m, i); return end < 0 ? null : { start: i, end }; }
    }
  }
  return null;
}

/** The innermost `{ }` block enclosing `idx`: { start, end } or null. */
function enclosingBlock(m, idx) {
  let depth = 0;
  for (let i = idx; i >= 0; i -= 1) {
    if (m[i] === '}') depth += 1;
    else if (m[i] === '{') {
      if (depth > 0) { depth -= 1; continue; }
      const end = matchClose(m, i);
      return end < 0 ? null : { start: i, end };
    }
  }
  return null;
}

/** A small arithmetic evaluator for a cap: numbers, * + - <<, parentheses. */
function evalNumeric(expr) {
  const toks = String(expr).replace(/_/g, '').match(/\d+\.?\d*|<<|[()*+\-/]|\S/g) || [];
  let p = 0;
  const peek = () => toks[p];
  const prim = () => {
    const t = toks[p++];
    if (t === '(') { const v = sum(); if (toks[p++] !== ')') throw new Error('x'); return v; }
    if (/^\d/.test(t || '')) return parseFloat(t);
    throw new Error('x');
  };
  const prod = () => { let v = prim(); while (peek() === '*' || peek() === '/') { const o = toks[p++]; const r = prim(); v = o === '*' ? v * r : v / r; } return v; };
  const add = () => { let v = prod(); while (peek() === '+' || peek() === '-') { const o = toks[p++]; const r = prod(); v = o === '+' ? v + r : v - r; } return v; };
  const sum = () => { let v = add(); while (peek() === '<<') { p += 1; v *= 2 ** add(); } return v; };
  try { const v = sum(); return p === toks.length ? v : null; } catch { return null; }
}

/**
 * The numeric value of a cap expression, or null (not resolvable). Identifiers
 * resolve through `const NAME = expr` in the function, then the file, then the
 * relative files it imports (one hop); `opts.x ?? D` is judged by its default.
 */
function resolveValue(expr, ctx, depth = 0) {
  if (depth > 4) return null;
  const parts = String(expr).split(/\?\?|\|\|/);
  const e = parts[parts.length - 1].trim().replace(/^\(|\)$/g, '').trim();
  if (/^(?:Infinity|Number\.(?:POSITIVE_INFINITY|MAX_SAFE_INTEGER))$/.test(e)) return Infinity;
  const num = evalNumeric(e);
  if (num !== null) return num;
  if (!/^[A-Za-z_$][\w$]*$/.test(e)) return null;
  const decl = new RegExp(`(?:const|let|var)\\s+${e.replace(/\$/g, '\\$')}\\s*(?::[^=;]+)?=\\s*([^;\\n]+)`);
  for (const text of [ctx.fnRaw, ctx.raw, ...ctx.importedRaw()]) {
    const m = decl.exec(text);
    if (m) return resolveValue(m[1], ctx, depth + 1);
  }
  return null;
}

/** Relative imports of a file: local name -> { file } resolved against `fileSet`. */
function importMap(raw, file, fileSet) {
  const out = new Map();
  const dir = path.dirname(file);
  const resolve = (spec) => {
    if (!spec.startsWith('.')) return null;
    const direct = resolveImport(dir, spec, fileSet);
    if (direct) return direct;
    for (const cand of tsEquivalents(path.resolve(dir, spec))) if (fileSet.has(cand)) return cand;
    return null;
  };
  const named = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g;
  const req = /(?:const|let|var)\s+\{([^}]*)\}\s*=\s*require\(\s*['"]([^'"]+)['"]\s*\)/g;
  for (const re of [named, req]) {
    let m;
    while ((m = re.exec(raw)) !== null) {
      const target = resolve(m[2]);
      if (!target) continue;
      for (const part of m[1].split(',')) {
        const [orig, local] = part.trim().replace(/^type\s+/, '').split(/\s+as\s+|\s*:\s*/);
        if (orig) out.set((local || orig).trim(), { file: target, name: orig.trim() });
      }
    }
  }
  return out;
}

/** The receiver expression's start for a `.split` whose dot is at `dot`. */
/** Start of the callee name written just before the '(' at `open`, or `open` when there is none. */
function calleeStart(m, open) {
  let k = open;
  while (k > 0 && /\s/.test(m[k - 1])) k -= 1;
  const end = k;
  while (k > 0 && WORD.test(m[k - 1])) k -= 1;
  const word = m.slice(k, end);
  return k < end && !/^(?:await|return|typeof|void|yield|case|throw|else|do|in|of|new)$/.test(word) ? k : open;
}

function receiverStart(m, dot) {
  let i = dot;
  for (;;) {
    while (i > 0 && /\s/.test(m[i - 1])) i -= 1;
    const c = m[i - 1];
    if (c === ')' || c === ']') {
      i = matchOpenBack(m, i - 1);
      // A call: its callee name belongs to the receiver (`toString()`, `concat(chunks)`).
      if (c === ')') i = calleeStart(m, i);
    }
    else if (c && WORD.test(c)) { while (i > 0 && WORD.test(m[i - 1])) i -= 1; } else break;
    if (i < 0) return -1;
    while (i > 0 && /\s/.test(m[i - 1])) i -= 1;
    if (m[i - 1] === '.') { i -= 1; continue; }
    if (m[i - 1] === '?' && m[i] === '.') { i -= 1; continue; }
    break;
  }
  return i;
}

/** Does the value split at (masked) index `closeIdx` get walked line by line? */
function isWalked(m, from, to, splitStart, splitEnd) {
  let j = splitEnd + 1;
  // Pass-through links: filter(Boolean), trim, toString.
  for (;;) {
    const tail = m.slice(j);
    const link = /^\s*\.\s*(filter|trim|toString)\s*\(/.exec(tail);
    if (!link) break;
    const open = j + link[0].length - 1;
    const close = matchClose(m, open);
    if (close < 0) return false;
    if (link[1] === 'filter' && close - open > 12) return true; // a real predicate is per-line work
    j = close + 1;
  }
  const tail = m.slice(j);
  if (new RegExp(`^\\s*\\.\\s*(?:${WALKERS})\\s*\\(`).test(tail)) return true;
  const before = m.slice(Math.max(from, splitStart - 200), splitStart);
  if (/\bof\s*\(?\s*$/.test(before) && /\bfor\s*(?:await\s*)?\([^)]*\bof\s*\(?\s*$/.test(before)) return true;
  const assign = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=;]+)?=\s*(?:await\s+)?\(?\s*$/.exec(before);
  if (!assign) return false;
  const v = assign[1];
  const rest = m.slice(splitEnd, to);
  return new RegExp(`\\bfor\\s*\\([^)]*\\bof\\s+${v}\\b|\\b${v}\\s*\\.\\s*(?:${WALKERS})\\s*\\(|\\bfor\\s*\\([^;)]*;[^;)]*<\\s*${v}\\.length`).test(rest);
}

/** Newline split sites of `name` in [from, to): [{ idx, line }] that are walked. */
function walkedSplitsOf(m, raw, from, to, name, lineOf) {
  const hits = [];
  const re = /\.\s*split\s*\(/g;
  re.lastIndex = from;
  let sp;
  while ((sp = re.exec(m)) !== null && sp.index < to) {
    const open = sp.index + sp[0].length - 1;
    const close = matchClose(m, open);
    if (close < 0 || !NEWLINE_ARG.test(raw.slice(open + 1, close))) continue;
    const start = receiverStart(m, sp.index);
    if (start < 0) continue;
    const recv = m.slice(start, sp.index).replace(/^\s*await\s*/, '').trim();
    const bare = recv.replace(/\s*\.\s*(?:trim|toString)\s*\(\s*\)\s*$/, '');
    const matches = name ? new RegExp(`^\\(?${name.replace(/\$/g, '\\$')}$`).test(bare) : (INLINE_PRODUCER.test(bare) || INLINE_PRODUCER.test(recv));
    if (matches && isWalked(m, from, to, start, close)) hits.push({ idx: sp.index, recv, line: lineOf(sp.index) });
  }
  return hits;
}

/** Every producer of a whole-stream string in [from, to): [{ name, idx, kind }]. */
function producers(m, raw, from, to, ctx) {
  const body = m.slice(from, to);
  const out = [];
  const streamy = STREAM_EVIDENCE.test(body) || /\.on\(\s*['"]data['"]/.test(raw.slice(from, to));
  const decl = '(?:(?:const|let|var)\\s+)?([A-Za-z_$][\\w$]*)\\s*(?::[^=;]+)?=\\s*';
  let mm;
  if (streamy) {
  const concat = new RegExp(`${decl}Buffer\\.concat\\s*\\([^)]*\\)\\s*\\.(?:toString|subarray)`, 'g');
  while ((mm = concat.exec(body)) !== null) {
    if (/\.push\s*\(/.test(body)) out.push({ name: mm[1], idx: from + mm.index, kind: 'Buffer.concat(chunks).toString()' });
  }
  const resp = new RegExp(`${decl}\\(?\\s*await\\s+new\\s+Response\\s*\\(\\s*[\\w$.]*(?:stdout|stderr|body)[^)]*\\)\\s*\\.text\\s*\\(`, 'g');
  while ((mm = resp.exec(body)) !== null) out.push({ name: mm[1], idx: from + mm.index, kind: 'await new Response(stream).text()' });
  const fetched = new Set(['req', 'request']);
  const fre = /(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*await\s+[\w$.]*\bfetch\s*\(/g;
  while ((mm = fre.exec(body)) !== null) fetched.add(mm[1]);
  const text = new RegExp(`${decl}\\(?\\s*await\\s+([\\w$]+)\\s*\\.text\\s*\\(`, 'g');
  while ((mm = text.exec(body)) !== null) {
    if (fetched.has(mm[2])) out.push({ name: mm[1], idx: from + mm.index, kind: `await ${mm[2]}.text()` });
  }
  }
  if (streamy) {
    const acc = /([A-Za-z_$][\w$]*)\s*\+=\s*[\w$.]+\.(?:decode|toString)\s*\(/g;
    while ((mm = acc.exec(body)) !== null) {
      const v = mm[1];
      const blk = enclosingBlock(m, from + mm.index);
      const carried = new RegExp(`\\b${v.replace(/\$/g, '\\$')}\\s*=\\s*[\\w$.]+\\.pop\\s*\\(`).test(body);
      if (blk && !carried) out.push({ name: v, idx: blk.end, kind: `${v} += chunk (accumulated across a stream loop)` });
    }
  }
  const exec = /(?:const|let|var)\s+(?:\{\s*([\w$]+)[^}]*\}|([\w$]+))\s*=\s*await\s+[\w$.]+\s*\(/g;
  while ((mm = exec.exec(body)) !== null) {
    const open = body.indexOf('(', mm.index + mm[0].length - 1);
    const close = matchClose(body, open);
    if (close < 0) continue;
    const cap = /maxBuffer\s*:\s*([^,}]+)/.exec(raw.slice(from + open, from + close));
    if (!cap) continue; // the default maxBuffer is 1 MiB: bounded
    const v = resolveValue(cap[1], ctx);
    if (v !== null && v > MIB) out.push({ name: mm[1] || mm[2], idx: from + mm.index, kind: 'exec stdout (maxBuffer above 1 MiB)' });
  }
  return out;
}

/** Method links of the chain starting at `i` (after the receiver): [{ name, args, end }], plus where it stopped. */
function chainLinks(m, raw, i) {
  const links = [];
  const re = /^\s*\.\s*([A-Za-z_$][\w$]*)\s*\(/;
  let j = i;
  for (;;) {
    const l = re.exec(m.slice(j));
    if (!l) break;
    const open = j + l[0].length - 1;
    const close = matchClose(m, open);
    if (close < 0) return { links, end: -1 };
    links.push({ name: l[1], args: raw.slice(open + 1, close) });
    j = close + 1;
  }
  return { links, end: j };
}

// Links after a cap that cannot grow the value.
const SHRINK_SAFE = /^(?:toString|trim|trimStart|trimEnd)$/;

/**
 * Is the declared producer at `idx` (`name = Buffer.concat(x)...`) capped by a link of its OWN
 * method chain, `.slice/.substring/.subarray(0, N)`, with nothing after the cap that can grow the
 * value and the chain being the whole initializer? 'guarded' | 'unresolved' | 'none'.
 */
function chainCapVerdict(m, raw, idx, ctx) {
  const head = /^(?:(?:const|let|var)\s+)?[A-Za-z_$][\w$]*\s*(?::[^=;]+)?=\s*Buffer\s*\.\s*concat\s*\(/.exec(m.slice(idx, idx + 300));
  if (!head) return 'none';
  const open = idx + head[0].length - 1;
  const close = matchClose(m, open);
  if (close < 0) return 'unresolved';
  const { links, end } = chainLinks(m, raw, close + 1);
  const capAt = links.map((l, k) => (/^(?:slice|substring|subarray)$/.test(l.name) && /^\s*0\s*,/.test(l.args) ? k : -1)).filter((k) => k >= 0);
  if (!capAt.length) return 'none';
  if (end < 0) return 'unresolved';
  const rest = m.slice(end);
  const term = /^\s*(.)/.exec(rest);
  const nl = /^[ \t]*\r?\n/.test(rest);
  if (term && /[+\-*/%|&^<>=?!]/.test(term[1])) return 'none'; // an operator extends the value past the chain, newline or not
  const clean = !term || /[;,})\]]/.test(term[1]) || (nl && /[A-Za-z_$]/.test(term[1]));
  if (!clean) return 'unresolved';
  let unresolved = false;
  for (const k of capAt) {
    if (!links.slice(k + 1).every((l) => SHRINK_SAFE.test(l.name))) continue;
    const n = links[k].args.replace(/^\s*0\s*,/, '');
    if (/lastIndexOf|indexOf|\.length|Math\./.test(n) || n.includes(',')) continue;
    const v = resolveValue(n, ctx);
    if (v === null) unresolved = true;
    else if (v <= MIB) return 'guarded';
  }
  return unresolved ? 'unresolved' : 'none';
}

/** 'guarded' | 'unresolved' | 'none': is the read capped at 1 MiB or less? */
function capVerdict(m, raw, from, to, name, ctx, chainIdx = -1) {
  const body = m.slice(from, to);
  if (/content-length/i.test(raw.slice(from, to))) return 'guarded';
  let unresolved = false;
  const cmp = /([\w$.]*(?:byte|size|length|total|received|len|count)[\w$.]*)[^;{}<>=]*?([<>]=?)\s*([A-Za-z_$][\w$.]*|\(?\d[\d_*+\-<() ]*)/gi;
  let c;
  while ((c = cmp.exec(body)) !== null) {
    if (!/max|limit|cap|bytes|size|\d/i.test(c[3]) || /^(?:typeof|number|string)$/.test(c[3])) continue;
    if (!ABORT.test(body.slice(c.index, c.index + 320))) continue;
    const v = resolveValue(c[3], ctx);
    if (v === null) unresolved = true;
    else if (v <= MIB) return 'guarded';
  }
  const sl = name === '' ? /(?!)/g : new RegExp(`\\b${name.replace(/\$/g, '\\$')}\\s*\\.\\s*(?:slice|substring|substr)\\s*\\(\\s*0\\s*,\\s*([^)]+)\\)`, 'g');
  while ((c = sl.exec(body)) !== null) {
    if (/lastIndexOf|indexOf|\.length|Math\./.test(c[1])) continue; // a position, not a cap
    const v = resolveValue(c[1], ctx);
    if (v === null) unresolved = true;
    else if (v <= MIB) return 'guarded';
  }
  if (chainIdx >= 0) {
    const v = chainCapVerdict(m, raw, chainIdx, ctx);
    if (v === 'guarded') return 'guarded';
    if (v === 'unresolved') unresolved = true;
  }
  return unresolved ? 'unresolved' : 'none';
}

/** The `{` that opens a function body starting after its `)`, skipping a return type's own braces. */
function bodyBrace(m, from) {
  let angle = 0;
  for (let i = from; i < m.length; i += 1) {
    const c = m[i];
    if (c === '<') angle += 1;
    else if (c === '>' && m[i - 1] !== '=' && angle > 0) angle -= 1;
    else if (c === '=' && m[i + 1] === '>') i += 1;
    else if (c === ';') return -1;
    else if (c === '{') {
      if (angle > 0 || /[:|&,<]\s*$/.test(m.slice(Math.max(0, i - 3), i))) { const e = matchClose(m, i); if (e < 0) return -1; i = e; } else return i;
    }
  }
  return -1;
}

/** Does the callee `fn` (in `file`) split parameter `k` on newlines and walk it? */
function calleeWalks(fn, k, file, ctx) {
  const raw = ctx.read(file);
  if (raw === null) return false;
  const m = ctx.mask(raw, file);
  const re = new RegExp(`(?:function\\s+${fn}\\s*\\(|(?:const|let)\\s+${fn}\\s*(?::[^=]+)?=\\s*(?:async\\s*)?\\()([^)]*)\\)`);
  const d = re.exec(m);
  if (!d) return false;
  const param = (d[1].split(',')[k] || '').trim().replace(/^\.\.\./, '').split(/[:=?]/)[0].trim();
  if (!param) return false;
  const open = bodyBrace(m, d.index + d[0].length);
  const end = open < 0 ? -1 : matchClose(m, open);
  if (end < 0) return false;
  const lineOf = () => 0;
  return walkedSplitsOf(m, raw, open, end, param, lineOf).length > 0;
}

/** Callee one level in: is `name` passed to a resolvable function that walks its lines? */
function passedToWalker(m, raw, from, to, name, ctx) {
  const imports = ctx.imports();
  const call = new RegExp(`(?<![\\w$])\\$*([A-Za-z_][\\w$]*)\\s*\\(([^()]*\\b${name.replace(/\$/g, '\\$')}\\b[^()]*)\\)`, 'g');
  let c;
  const body = m.slice(from, to);
  while ((c = call.exec(body)) !== null) {
    const k = c[2].split(',').findIndex((a) => a.trim() === name);
    if (k < 0) continue;
    const imp = imports.get(c[1]);
    const file = imp ? imp.file : ctx.file;
    if (calleeWalks(imp ? imp.name : c[1], k, file, ctx)) return { fn: c[1], idx: from + c.index };
  }
  return null;
}

/**
 * @param {object} p  { m: masked text, raw, file, fileSet, mask(raw,file), read(file), lineOf(idx) }
 * @returns {{ hits: Array<{line, source, splitLine, via}>, notChecked: string[] }}
 */
function findStreamDecodeStalls(p) {
  const { m, raw } = p;
  const hits = [];
  const notChecked = [];
  const fns = new Map();
  const anchor = /Buffer\s*\.\s*concat\s*\(|new\s+Response\s*\(|\.\s*text\s*\(\s*\)|\bmaxBuffer\b|\+=\s*[\w$.]+\.(?:decode|toString)\s*\(/g;
  let a;
  while ((a = anchor.exec(m)) !== null) {
    const fn = enclosingFunction(m, a.index);
    if (fn) fns.set(fn.start, fn);
  }
  let importsCache = null;
  const importedFiles = () => [...(importsCache || (importsCache = importMap(raw, p.file, p.fileSet))).values()];
  for (const fn of fns.values()) {
    const from = fn.start;
    const to = fn.end;
    const ctx = {
      raw, file: p.file, mask: p.mask, read: p.read, fnRaw: raw.slice(from, to),
      imports: () => importsCache || (importsCache = importMap(raw, p.file, p.fileSet)),
      importedRaw: () => importedFiles().map((i) => p.read(i.file)).filter((t) => t !== null),
    };
    if (/TextDecoder[\s\S]{0,200}stream\s*:\s*true|readline|createInterface/.test(raw.slice(from, to))) continue;
    const streamy = STREAM_EVIDENCE.test(m.slice(from, to));
    if (streamy && capVerdict(m, raw, from, to, '', ctx) === 'none') {
      for (const site of walkedSplitsOf(m, raw, from, to, null, p.lineOf)) {
        hits.push({ line: site.line, source: 'a whole stream joined inline', sourceLine: site.line, via: null });
      }
    }
    for (const prod of producers(m, raw, from, to, ctx)) {
      const verdict = capVerdict(m, raw, from, to, prod.name, ctx, /accumulated/.test(prod.kind) ? -1 : prod.idx);
      if (verdict === 'guarded') continue;
      let site = walkedSplitsOf(m, raw, prod.idx, to, prod.name, p.lineOf)[0];
      let via = null;
      if (!site) {
        const callee = passedToWalker(m, raw, prod.idx, to, prod.name, ctx);
        if (callee) { site = { line: p.lineOf(callee.idx) }; via = callee.fn; }
      }
      if (!site) continue;
      if (verdict === 'unresolved') { notChecked.push(`${p.lineOf(prod.idx)}`); continue; }
      hits.push({ line: site.line, source: prod.kind, sourceLine: p.lineOf(prod.idx), via });
    }
  }
  return { hits, notChecked };
}

// A file that starts the server or is a Pages-Router API file is a root too.
const SERVER_ROOT_RE = /\bBun\.serve\s*\(|\bcreateServer\s*\(|\bapp\.listen\s*\(|\bserve\s*\(\s*\{/;

/**
 * The files that can run while a request is being served: every handler file
 * (route-grammar `hasRouteHandler`, a Pages-Router `pages/api` file, a file
 * that starts a server) and everything they reach through the shared import
 * graph's runtime view. Throws when the graph cannot be built — the caller
 * reports "not checked".
 */
function serverReachable(fileSet, projectRoot) {
  const graph = buildImportGraph({ projectRoot, files: [...fileSet] });
  // Runtime edges plus function-scoped (lazy) ones: a literal `await import("./x")`
  // is a real way for a request to reach `x`. Type-only edges are not.
  const adj = new Map();
  for (const e of graph.edges) {
    if (e.kind === 'type') continue;
    if (!adj.has(e.from)) adj.set(e.from, []);
    adj.get(e.from).push(e.to);
  }
  const seen = new Set();
  const stack = [];
  for (const f of fileSet) {
    let text = '';
    try { text = fs.readFileSync(f, 'utf-8'); } catch { continue; }
    if (hasRouteHandler(text) || SERVER_ROOT_RE.test(text) || /(?:^|[\\/])pages[\\/]api[\\/]/.test(f)) { seen.add(f); stack.push(f); }
  }
  while (stack.length) {
    for (const to of adj.get(stack.pop()) || []) {
      if (!seen.has(to)) { seen.add(to); stack.push(to); }
    }
  }
  // A non-literal require()/import() in a reached file is a load the graph
  // cannot name: whatever it loads may be reachable too.
  let unknownLoads = false;
  for (const f of seen) if (graph.dynamic.has(f)) { unknownLoads = true; break; }
  return { seen, unknownLoads };
}

module.exports = {
  serverReachable, findStreamDecodeStalls, evalNumeric, enclosingFunction, MIB };
