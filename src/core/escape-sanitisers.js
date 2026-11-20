'use strict';
/**
 * ONE definition of "this function escapes its input for an output context",
 * for the taint engine (Doctrine 4). A function is a sanitiser by its BODY,
 * never by its name.
 *
 * merjax.com src/routes/claude-deploy.tsx:1290: `<script dangerouslySetInnerHTML=
 * {{ __html: detailScript(loop.id) }}>`, where detailScript embeds its parameter
 * only as `${jsonForScript(loopId)}`, and jsonForScript is JSON.stringify
 * followed by replacement of < > & U+2028 U+2029 with \uXXXX forms. The value is
 * escaped for a script element. It was reported as DOM injection.
 *
 * Two contexts, and a function proves ONE of them:
 *   script  JSON.stringify, then every `<` `>` `&` replaced by a backslash
 *           escape (\u003c). `</script>` can no longer close the element.
 *   html    every `&` `<` `>` `"` replaced by an entity. Sound for HTML text and
 *           a quoted attribute; NOT for a URL attribute (href=, src=...), where
 *           `javascript:` survives entity escaping, and NOT for script text.
 *
 * POSITIVE PROOF ONLY. Replacements count when they are global (a regex with the
 * g flag, replaceAll, split/join, or a for-of over a const table of pairs) and
 * their VALUE, decoded as a JS string literal, is the escape form (the source
 * '\u003c' is the character `<` itself and proves nothing). A body that returns
 * its parameter bare, escapes only some of the characters, uses a non-global
 * string replace, or is merely named escapeHtml, is not an escaper. Callback
 * replacers count only as a lookup into a const object whose values are the
 * escape forms. Anything unsure is not a sanitiser.
 */

const CODES = { '<': 0x3c, '>': 0x3e, '&': 0x26, '"': 0x22 };
const SCRIPT_CHARS = ['<', '>', '&'];
const HTML_CHARS = ['&', '<', '>', '"'];
const ENTITY = { '&': /^&(?:amp|#0*38|#x0*26);$/i, '<': /^&(?:lt|#0*60|#x0*3c);$/i, '>': /^&(?:gt|#0*62|#x0*3e);$/i, '"': /^&(?:quot|#0*34|#x0*22);$/i };
const APOS = /^&(?:apos|#0*39|#x0*27);$/i;
const scriptForm = (ch, v) => new RegExp(String.raw`^\\(?:u00${CODES[ch].toString(16)}|x${CODES[ch].toString(16)})$`, 'i').test(v);

// `src` with comments blanked (code) and with string, template and regex
// contents blanked too (sk, for brace matching). Both keep every offset.
function scan(src) {
  const code = src.split('');
  const sk = src.split('');
  const blank = (arr, a, b) => { for (let k = a; k < b; k += 1) if (arr[k] !== '\n') arr[k] = ' '; };
  const hide = (a, b) => { for (let k = a; k < b; k += 1) if (sk[k] !== '\n') sk[k] = '_'; };
  let prev = '';
  const template = (start) => {
    let k = start + 1;
    while (k < src.length && src[k] !== '`') {
      if (src[k] === '\\') k += 2;
      else if (src[k] === '$' && src[k + 1] === '{') { k = holeEnd(k + 2); }
      else k += 1;
    }
    return k + 1;
  };
  const holeEnd = (start) => {
    let depth = 1;
    let k = start;
    while (k < src.length && depth > 0) {
      const c = src[k];
      if (c === '`') { k = template(k); continue; }
      if (c === '"' || c === "'") { k += 1; while (k < src.length && src[k] !== c && src[k] !== '\n') k += src[k] === '\\' ? 2 : 1; }
      if (c === '{') depth += 1;
      else if (c === '}') depth -= 1;
      k += 1;
    }
    return k;
  };
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const two = src.slice(i, i + 2);
    if (two === '//') { const e = src.indexOf('\n', i); const end = e === -1 ? src.length : e; blank(code, i, end); blank(sk, i, end); i = end; continue; }
    if (two === '/*') { const e = src.indexOf('*/', i + 2); const end = e === -1 ? src.length : e + 2; blank(code, i, end); blank(sk, i, end); i = end; continue; }
    if (c === '"' || c === "'") {
      let k = i + 1;
      while (k < src.length && src[k] !== c && src[k] !== '\n') k += src[k] === '\\' ? 2 : 1;
      hide(i + 1, k); i = k + 1; prev = c; continue;
    }
    if (c === '`') { const end = template(i); hide(i + 1, end - 1); i = end; prev = c; continue; }
    if (c === '/' && (prev === '' || /[(,=:[!&|?{};+\-*%<>~^]/.test(prev) || /(?:return|typeof)$/.test(src.slice(Math.max(0, i - 7), i).trim()))) {
      let k = i + 1;
      let cls = false;
      while (k < src.length && src[k] !== '\n' && (cls || src[k] !== '/')) { if (src[k] === '\\') k += 1; else if (src[k] === '[') cls = true; else if (src[k] === ']') cls = false; k += 1; }
      hide(i + 1, k); i = k + 1; prev = '/'; continue;
    }
    if (!/\s/.test(c)) prev = c;
    i += 1;
  }
  return { code: code.join(''), sk: sk.join('') };
}

function matchClose(sk, open, o, c) {
  let depth = 0;
  for (let k = open; k < sk.length; k += 1) {
    if (sk[k] === o) depth += 1;
    else if (sk[k] === c && --depth === 0) return k;
  }
  return -1;
}

// The value of a JS string literal token, or null.
function literal(tok) {
  const m = /^\s*(['"`])((?:\\[\s\S]|(?!\1)[^\\])*)\1\s*$/.exec(tok || '');
  if (!m || (m[1] === '`' && m[2].includes('${'))) return null;
  return m[2].replace(/\\(u\{([0-9a-f]+)\}|u([0-9a-f]{4})|x([0-9a-f]{2})|([\s\S]))/gi, (_, __, a, b, x, ch) => {
    const hex = a || b || x;
    if (hex) return String.fromCodePoint(parseInt(hex, 16));
    return { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', v: '\v', 0: '\0' }[ch] ?? ch;
  });
}

const LIT = String.raw`(?:'(?:\\.|[^'\\])*'|"(?:\\.|[^"\\])*"|` + '`(?:\\\\.|[^`\\\\$])*`)';

// Pairs `{ char: value }` in a table literal's text (array of pairs or object).
function pairsOf(body) {
  const out = {};
  for (const m of body.matchAll(new RegExp(String.raw`\[\s*(${LIT})\s*,\s*(${LIT})\s*\]`, 'g'))) out[literal(m[1])] = literal(m[2]);
  for (const m of body.matchAll(new RegExp(String.raw`(?:^|[,{\s])(${LIT}|[\w$]+)\s*:\s*(${LIT})`, 'g'))) out[literal(m[1]) ?? m[1]] = literal(m[2]);
  return out;
}

// A CONST table literal declared in the file (a let/var table can be mutated
// before the call, so it proves nothing).
function tablePairs(code, sk, name) {
  const decl = new RegExp(String.raw`\bconst\s+${name.replace(/\$/g, '\\$')}\b[^=;]*=\s*(?:new\s+Map\s*\(\s*)?([[{])`).exec(sk);
  if (!decl) return null;
  const open = decl.index + decl[0].length - 1;
  const end = matchClose(sk, open, sk[open], sk[open] === '[' ? ']' : '}');
  return end === -1 ? null : pairsOf(code.slice(open, end + 1));
}

const regexChars = (src) => {
  const one = /^(?:\\u([0-9a-f]{4})|\\(.)|(.))$/is.exec(src);
  if (one) return [one[1] ? String.fromCharCode(parseInt(one[1], 16)) : (one[2] || one[3])];
  const cls = /^\[((?:\\.|[^\]\\])*)\]$/s.exec(src);
  if (!cls) return null;
  return [...cls[1].replace(/\\u([0-9a-f]{4})/gi, (_, h) => String.fromCharCode(parseInt(h, 16))).replace(/\\(.)/g, '$1')];
};

// Top-level comma split of the argument text between `open` and `close` in `bsk`.
function callArgs(body, bsk, open, close) {
  const args = [];
  let depth = 0;
  let from = open + 1;
  for (let k = open + 1; k < close; k += 1) {
    const c = bsk[k];
    if ('([{'.includes(c)) depth += 1;
    else if (')]}'.includes(c)) depth -= 1;
    else if (c === ',' && depth === 0) { args.push(body.slice(from, k)); from = k + 1; }
  }
  args.push(body.slice(from, close));
  return args;
}

const IDENT = /^\s*([\w$]+)\s*$/;

// One `.replace(` / `.replaceAll(` / `.split(...).join(` call: { map } when it is
// understood (an empty map when it replaces nothing useful, e.g. a non-global
// string replace), null when its shape is not understood.
function oneReplace(kind, a, joinArg, code, sk, loops) {
  const first = a[0] || '';
  const re = /^\s*\/((?:\\.|\[(?:\\.|[^\]\\])*\]|[^/\\\n[])+)\/([a-z]*)\s*$/s.exec(first);
  const str = literal(first);
  if (kind === 'split') {
    const val = literal(joinArg);
    if (str !== null && val !== null) return { map: { [str]: val } };
    const f = IDENT.exec(first);
    return f && loops.has(f[1]) ? { map: {}, loop: true } : null;
  }
  const second = a[1] || '';
  if (re) {
    const chars = regexChars(re[1]);
    if (!chars) return null;
    const global = re[2].includes('g');
    const val = literal(second);
    if (val !== null) return { map: global && chars.length === 1 ? { [chars[0]]: val } : {} };
    const inline = /\}\s*\[\s*[\w$]+\s*\]/.test(second) && /\{/.test(second) ? pairsOf(second) : null;
    const lookup = /(?:=>|return)\s*([\w$]+)\s*\[|function\s*\(\s*\w+\s*\)\s*\{\s*return\s+([\w$]+)\s*\[/.exec(second);
    const name = lookup && (lookup[1] || lookup[2]);
    const pairs = inline || (name && tablePairs(code, sk, name));
    if (!pairs) return null;
    return { map: global ? Object.fromEntries(chars.filter((ch) => ch in pairs).map((ch) => [ch, pairs[ch]])) : {} };
  }
  if (str !== null) {
    const val = literal(second);
    if (val === null) return null;
    return { map: kind === 'replaceAll' ? { [str]: val } : {} };
  }
  const f = IDENT.exec(first);
  const t = IDENT.exec(second);
  return f && t && loops.has(f[1]) && loops.get(f[1]).t === t[1] ? { map: {}, loop: true } : null;
}

// Every replacement in `body`: { ops: [{ at, map }], judged }. judged is false
// when any replace / replaceAll / split call has a shape not understood, or the
// body calls something else (a helper that may be the real sanitiser).
function replacements(body, code, sk) {
  const bsk = scan(body).sk;
  const ops = [];
  const loops = new Map();
  const loopRe = /for\s*\(\s*(?:const|let|var)\s*\[\s*([\w$]+)\s*,\s*([\w$]+)\s*\]\s*of\s*(?:Object\s*\.\s*entries\s*\(\s*)?([\w$]+)\s*\)?\s*\)/g;
  for (const m of bsk.matchAll(loopRe)) {
    const pairs = tablePairs(code, sk, m[3]);
    // A let/var table is understood but proves nothing (it can be mutated).
    if (!pairs && !new RegExp(String.raw`\b(?:let|var)\s+${m[3].replace(/\$/g, '\\$')}\b`).test(sk)) continue;
    loops.set(m[1], { t: m[2] });
    if (pairs) ops.push({ at: m.index, map: pairs });
  }
  let judged = true;
  for (const m of bsk.matchAll(/\.\s*(replaceAll|replace|split)\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = matchClose(bsk, open, '(', ')');
    if (close === -1) { judged = false; continue; }
    let joinArg = null;
    if (m[1] === 'split') {
      const j = /^\s*\.\s*join\s*\(/.exec(bsk.slice(close + 1));
      if (j) { const jo = close + j[0].length; const jc = matchClose(bsk, jo, '(', ')'); joinArg = jc === -1 ? null : body.slice(jo + 1, jc); }
    }
    const r = oneReplace(m[1], callArgs(body, bsk, open, close), joinArg, code, sk, loops);
    if (!r) judged = false;
    else if (!r.loop) ops.push({ at: m.index, map: r.map });
  }
  for (const m of bsk.matchAll(/(?<![\w$])([A-Za-z_$][\w$]*)\s*\(/g)) if (!KNOWN_CALLS.has(m[1])) judged = false;
  return { ops, judged };
}

const KNOWN_CALLS = new Set(['replace', 'replaceAll', 'split', 'join', 'String', 'stringify', 'toString', 'trim', 'trimStart', 'trimEnd', 'if', 'for', 'while', 'switch', 'return', 'function', 'typeof', 'catch', 'entries', 'Object']);

// `return <param>` with nothing after it: the parameter handed back unchanged.
// (`return s\n  .replace(...)` continues on the next line and is not bare.)
const bareReturn = (body, params) => {
  const re = /(?<![\w$.])return\s+([\w$]+)\s*(?:;|(?=\})|$)/g;
  for (const m of body.matchAll(re)) if (params.includes(m[1])) return true;
  return false;
};

/**
 * { kinds, judged }. kinds are the contexts the body escapes for: `script`,
 * `html` (& < > "), `text` (& < > only: sound for HTML text, not attributes).
 * judged is false when the body could not be read (unknown call or replace
 * shape): the caller then keeps the old name rule rather than firing on it.
 */
function bodyKinds(body, params, code, sk) {
  const kinds = new Set();
  const { ops, judged } = replacements(body, code, sk);
  if (!params.length || bareReturn(body, params)) return { kinds, judged };
  const stringify = /JSON\s*\.\s*stringify\s*\(/.exec(body);
  const after = stringify ? ops.filter((o) => o.at > stringify.index) : [];
  const has = (ch, ok, pool) => pool.some((o) => o.map[ch] !== undefined && ok(o.map[ch]));
  if (stringify && SCRIPT_CHARS.every((ch) => has(ch, (v) => scriptForm(ch, v), after))) kinds.add('script');
  const entity = (ch) => has(ch, (v) => ENTITY[ch].test(v), ops);
  if (['&', '<', '>'].every(entity)) kinds.add('text');
  if (HTML_CHARS.every(entity)) kinds.add('html');
  if (kinds.has('html') && has("'", (v) => APOS.test(v), ops)) kinds.add('sq');
  return { kinds, judged };
}

function paramList(text) {
  if (/[{}[\]]|\.\.\./.test(text)) return null;
  return text.split(',').map((p) => p.trim().replace(/\?$/, '').split(/[=:]/)[0].trim()).filter(Boolean);
}

/**
 * What a file declares: `defs` (name -> { params, body, kinds }), `exports`
 * (exported name -> local name) and `imports` (local name -> { spec, name }).
 */
function analyseEscapers(text) {
  const { code, sk } = scan(String(text || ''));
  const defs = new Map();
  const fnRe = /(?<![\w$.])function\s*\*?\s*([\w$]+)\s*\(/g;
  const put = (name, params, body) => {
    if (!params || defs.has(name)) return;
    const r = bodyKinds(body, params, code, sk);
    defs.set(name, { params, body, kinds: r.kinds, judged: r.judged });
  };
  for (const m of sk.matchAll(fnRe)) {
    const po = m.index + m[0].length - 1;
    const pc = matchClose(sk, po, '(', ')');
    const bo = pc === -1 ? -1 : sk.indexOf('{', pc);
    if (bo === -1 || sk.slice(pc, bo).includes(';')) continue;
    const be = matchClose(sk, bo, '{', '}');
    if (be !== -1) put(m[1], paramList(code.slice(po + 1, pc)), code.slice(bo + 1, be));
  }
  const arrow = /(?:const|let|var)\s+([\w$]+)\s*(?::[^=]+)?=\s*(?:async\s*)?\(([^()]*)\)\s*(?::[^=>]+)?=>\s*/g;
  for (const m of sk.matchAll(arrow)) {
    const start = m.index + m[0].length;
    if (sk[start] === '{') { const e = matchClose(sk, start, '{', '}'); if (e !== -1) put(m[1], paramList(m[2]), code.slice(start + 1, e)); continue; }
    let k = start;
    let depth = 0;
    for (; k < sk.length; k += 1) {
      const c = sk[k];
      if ('([{'.includes(c)) depth += 1;
      else if (')]}'.includes(c)) { if (--depth < 0) break; }
      else if (depth === 0 && (c === ';' || (c === '\n' && !/^\s*[.+?:|&]/.test(sk.slice(k + 1, k + 80).replace(/^\s*\n/, ''))))) break;
    }
    put(m[1], paramList(m[2]), `return ${code.slice(start, k)}`);
  }
  return { defs, exports: exportsOf(code), imports: importsOf(code), code, sk };
}

function exportsOf(code) {
  const out = new Map();
  for (const m of code.matchAll(/export\s+(?:async\s+)?(?:function\s*\*?|const|let|var)\s+([\w$]+)/g)) out.set(m[1], m[1]);
  for (const m of code.matchAll(/export\s+default\s+(?:async\s+)?function\s+([\w$]+)/g)) out.set('default', m[1]);
  for (const m of code.matchAll(/export\s+default\s+([\w$]+)\s*;?\s*$/gm)) out.set('default', m[1]);
  for (const m of code.matchAll(/export\s*\{([^}]*)\}(?!\s*from)/g)) for (const p of m[1].split(',')) { const [a, b] = p.trim().split(/\s+as\s+/); if (a) out.set(b || a, a); }
  for (const m of code.matchAll(/module\s*\.\s*exports\s*=\s*\{([^}]*)\}/g)) for (const p of m[1].split(',')) { const [a, b] = p.trim().split(':').map((s) => s.trim()); if (a) out.set(a, b || a); }
  for (const m of code.matchAll(/(?:module\s*\.\s*)?exports\s*\.\s*([\w$]+)\s*=\s*([\w$]+)\s*;/g)) out.set(m[1], m[2]);
  return out;
}

function importsOf(code) {
  const out = new Map();
  const member = (list, spec) => { for (const p of list.split(',')) { const t = p.trim().replace(/^type\s+/, ''); if (!t || /^type\s/.test(p.trim())) continue; const [a, b] = t.split(/\s+as\s+/); out.set(b || a, { spec, name: a }); } };
  for (const m of code.matchAll(/import\s+(?!type\b)(?:([\w$]+)\s*,?\s*)?(?:\{([^}]*)\})?\s*from\s*['"]([^'"]+)['"]/g)) {
    if (m[1]) out.set(m[1], { spec: m[3], name: 'default' });
    if (m[2]) member(m[2], m[3]);
  }
  for (const m of code.matchAll(/(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require\s*\(\s*['"]([^'"]+)['"]\s*\)/g)) {
    for (const p of m[1].split(',')) { const [a, b] = p.trim().split(':').map((s) => s.trim()); if (a) out.set(b || a, { spec: m[2], name: a }); }
  }
  return out;
}

const BEFORE_WINDOW = 400;

// `line` with every bare call `name(...)` for which `pick(name, before)` is true
// blanked. ONE left-to-right pass: parens are paired once, the output is built
// from segments, and `before` is a bounded window, so the work is linear in the
// line (a line of 'f(x) ' x 40k took 4.3 s with the re-slicing version).
function blankCalls(line, pick) {
  const close = new Int32Array(line.length).fill(-1);
  const stack = [];
  for (let k = 0; k < line.length; k += 1) {
    if (line[k] === '(') stack.push(k);
    else if (line[k] === ')' && stack.length) close[stack.pop()] = k;
  }
  const parts = [];
  let last = 0;
  const re = /(?<![\w$.])([\w$]+)\s*\(/g;
  let m;
  while ((m = re.exec(line))) {
    const open = m.index + m[0].length - 1;
    const end = close[open];
    if (end === -1 || !pick(m[1], line.slice(Math.max(0, m.index - BEFORE_WINDOW), m.index))) continue;
    parts.push(line.slice(last, m.index), '0'.repeat(end + 1 - m.index));
    last = end + 1;
    re.lastIndex = last;
  }
  parts.push(line.slice(last));
  return parts.join('');
}

/**
 * Contexts a FUNCTION makes safe for its arguments: its own body's escapes, plus
 * the wrapper case: every occurrence of every parameter sits inside a call that
 * `kindsOf(name)` says escapes for that context (detailScript(loopId) embeds
 * loopId only as jsonForScript(loopId)).
 */
function functionKinds(def, kindsOf) {
  const kinds = new Set(def.kinds);
  if (!def.params.length || /\b(?:this|arguments)\b/.test(def.body)) return kinds;
  for (const k of ['script', 'html', 'sq', 'text']) {
    const rest = blankCalls(def.body, (name) => kindsOf(name).has(k));
    const free = def.params.some((p) => new RegExp(String.raw`(?<![\w$.])${p.replace(/\$/g, '\\$')}(?![\w$])`).test(rest));
    if (!free && rest !== def.body) kinds.add(k);
  }
  return kinds;
}

// An attribute whose value is a URL or script, where an entity escape is unsound
// (`javascript:` survives it; a handler decodes entities before it runs).
const URL_ATTR_RE = /(?:href|src|action|formaction|srcdoc|style|data|poster|on[a-z]+)\s*=\s*(?:(\\?["'])(?:(?!\1)[\s\S])*|[^\s"'`>]*)$/i;

// The text before a call with JS string concatenation and template holes taken
// out, so `'<a href="' + esc(` reads as `<a href="`.
function markupBefore(prefix) {
  return String(prefix || '').replace(/\$\{/g, '').replace(/(["'`])\s*\+\s*(?:[\w$.()[\]]+\s*\+\s*)*(["'`])/g, '').replace(/["'`]\s*\+\s*$/, '').replace(/=>/g, '');
}

// Quote style of the attribute value open at the end of the tag text `tag`
// (from its `<`): `"`, `'`, or null (unquoted, or not in a value).
function openQuote(tag) {
  let q = null;
  for (let k = 0; k < tag.length; k += 1) {
    let c = tag[k];
    if (c === '\\' && (tag[k + 1] === '"' || tag[k + 1] === "'")) { k += 1; c = tag[k]; }
    if (q === null && (c === '"' || c === "'") && /=\s*\\?$/.test(tag.slice(Math.max(0, k - 4), k))) q = c;
    else if (q !== null && c === q) q = null;
  }
  return q;
}

/**
 * May a call whose escaper proves `kinds` stand at the end of `prefix`, in
 * `ctx` (`script` inside a script element, `style` inside a style element,
 * else `html`)? Script text needs the script escaper; CSS is never made safe by
 * an entity escape. Elsewhere: never in a URL or handler attribute; inside a
 * tag the value must be quoted and the escaper must escape THAT quote (`html`
 * for ", `sq` for '); in HTML text `& < >` is enough (`text`).
 */
function kindFits(kinds, ctx, prefix) {
  if (ctx === 'style') return false;
  if (ctx === 'script') return kinds.has('script');
  const p = markupBefore(prefix);
  if (URL_ATTR_RE.test(p)) return false;
  const lt = p.lastIndexOf('<');
  if (lt > p.lastIndexOf('>')) {
    const q = openQuote(p.slice(lt));
    return q === '"' ? kinds.has('html') : q === "'" ? kinds.has('sq') : false;
  }
  return kinds.has('html') || kinds.has('text');
}

/** The output context of a DOM-inject sink: `script`, `style` or `html`. */
function sinkContext(contextLines, sinkLine) {
  const text = String(contextLines || '');
  if (text.lastIndexOf('<style') > text.lastIndexOf('</style')) return 'style';
  const inScript = text.lastIndexOf('<script') > text.lastIndexOf('</script') || /script\w*\s*\.\s*(?:innerHTML|text)\b/i.test(sinkLine);
  return inScript ? 'script' : 'html';
}

module.exports = { analyseEscapers, functionKinds, blankCalls, sinkContext, kindFits };
