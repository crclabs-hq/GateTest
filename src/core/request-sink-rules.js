'use strict';
/**
 * Request-data sink rules, kept out of the 2,000-line security module:
 *
 *   findReflectedXss         res.send("<div>" + req.query.x + "</div>")
 *   findHardcodedJwtSecret   jwt.sign(payload, 'secret123')
 *   findSqlConcatInjection   db.query("SELECT … " + req.params.id)
 *
 * Pure functions over `lines` (raw) and `masked` (BaseModule._maskedLines:
 * strings blanked, comments removed, offsets preserved).
 *
 * A reflected value is clean only when THAT operand, as a whole, is a call of
 * a recognised escaper on it (the list has one home, `ESCAPER` in
 * src/core/inner-html-safety.js), a numeric coercion, or an inline
 * `.replace(/</g, '&lt;')` chain. `format(escapeHtml(a), req.query.q)` and
 * `escapeHtml(a, req.query.q)` are NOT clean: the escaper must wrap the
 * tainted argument itself. `JSON.stringify(x)` is deliberately not an escaper:
 * it leaves `<` intact, so inside HTML it still opens a tag.
 */

const { splitTopLevel, ESCAPER } = require('./inner-html-safety');
const { stripStringsAndComments } = require('./source-strip');
const { unwrapValue, narrowedBySwitch, functionDefs } = require('./guard-coverage');

const { REQUEST_DATA_RE } = require('./guard-text');
const REQUEST_ONLY_RE = new RegExp(`^${REQUEST_DATA_RE.source}$`);

const MAX_SPAN = 6;
const MAX_BACK = 40;
const RES_SINK_RE = /\b(res|response)\b(?:\s*\.\s*[A-Za-z]+\s*\([^()]*\))*\s*\.\s*(?:send|write|end)\s*\(/;
const JWT_CALL_RE = /\b(?:jwt|jsonwebtoken|jsonWebToken)\s*\.\s*(?:sign|verify)\s*\(/;
const NUMERIC_CALL_RE = /^(?:Number|parseInt|parseFloat|BigInt|Boolean)\s*\(/;
const ESCAPER_START_RE = new RegExp(`^(?:${ESCAPER.source})`);
const HTML_REPLACE_RE = /\.replace\(\s*\/[^/\n]*<[^/\n]*\/[a-z]*g[a-z]*\s*,\s*(['"`])&(?:lt|#0*60|#x0*3c);\1\s*\)/i;
const DIGITS_REPLACE_RE = /\.replace\(\s*\/(?:\\D|\[\^0-9\]|\[\^\\d\])\/g\s*,\s*(['"`])\1\s*\)/;
const PLAIN_VALUE_RE = /^(?:text\/plain|txt|json|application\/json)\b/i;
// Methods that cannot undo an escape: they only change case / trim / cut.
const SAFE_METHOD_TAIL_RE = /\.\s*(?:toUpperCase|toLowerCase|trim|trimStart|trimEnd|toString|slice|substring|substr)\s*\(([^()]*)\)\s*$/;
const STRING_LITERAL_RE = /^(['"])(?=[\s\S])(?:(?!\1)[^\\\n]|\\.)+\1$/;
const PUBLIC_PEM_RE = /^['"`]\s*-----BEGIN (?:RSA |EC )?(?:PUBLIC KEY|CERTIFICATE)-----/;

/** `text` is exactly one call whose callee matches `startRe`; returns its argument list or null. */
function wholeCall(text, startRe) {
  const m = startRe.exec(text);
  if (!m) return null;
  const open = m[0].length - 1;
  let depth = 0;
  for (let k = open; k < text.length; k++) {
    if (text[k] === '(') depth++;
    else if (text[k] === ')' && --depth === 0) return k === text.length - 1 ? text.slice(open + 1, k) : null;
  }
  return null;
}

/** The balanced `( ... )` argument text opened at `masked[i]` index `open`, raw and masked. */
function callArguments(lines, masked, i, open) {
  const M = masked.slice(i, i + MAX_SPAN).join('\n');
  const R = lines.slice(i, i + MAX_SPAN).join('\n');
  let depth = 0;
  for (let k = open; k < M.length; k++) {
    if (M[k] === '(') depth++;
    else if (M[k] === ')' && --depth === 0) return { raw: R.slice(open + 1, k), code: M.slice(open + 1, k) };
  }
  return null;
}

/**
 * A line without its trailing whitespace and one statement-ending `;`.
 * Linear: the lazy-capture-then-optional-tail regex this replaces went
 * super-linear on a long whitespace run (a minified or blanked line took
 * 24 s at 4000 spaces; thingsboard's worker-tbel.js never returned).
 */
function stripStatementEnd(line) {
  let s = String(line).trimEnd();
  if (s.endsWith(';')) s = s.slice(0, -1).trimEnd();
  return s;
}

const aliasIndexCache = new WeakMap();

/** Every `{name, line}` in the file that holds request data (computed once per file). */
function aliasIndex(masked) {
  let index = aliasIndexCache.get(masked);
  if (index) return index;
  index = [];
  for (let j = 0; j < masked.length; j++) {
    if (!(masked[j] || '').includes('=')) continue;
    const line = stripStatementEnd(masked[j]);
    const plain = line.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=([^;]*)$/);
    if (plain && REQUEST_ONLY_RE.test(unwrapValue(plain[2].trim()))) index.push({ name: plain[1], line: j });
    const destructured = line.match(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=([^;]*)$/);
    if (destructured && REQUEST_ONLY_RE.test(unwrapValue(destructured[2].trim()))) {
      for (const part of destructured[1].split(',')) {
        const name = part.split(':').pop().split('=')[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) index.push({ name, line: j });
      }
    }
  }
  aliasIndexCache.set(masked, index);
  return index;
}

/** Names that hold request data near the sink: `const q = req.query.q as string`, `const { a, b } = req.body`. */
function requestAliases(masked, sinkIdx) {
  const from = Math.max(0, sinkIdx - MAX_BACK);
  return aliasIndex(masked).filter((a) => a.line >= from && a.line < sinkIdx).map((a) => a.name);
}

/** Operands of a concatenation, with template-literal holes and parenthesised groups flattened. */
function segmentsOf(expr, depth = 0) {
  const ops = splitTopLevel(String(expr).trim(), '+');
  if (!ops) return null;
  const out = [];
  for (const o of ops) {
    if (o.startsWith('`') && o.endsWith('`')) {
      const inner = o.slice(1, -1);
      let last = 0;
      for (const h of inner.matchAll(/\$\{([^{}]*)\}/g)) {
        if (h.index > last) out.push(`\u0001${inner.slice(last, h.index)}\u0001`);
        const sub = depth < 4 ? segmentsOf(h[1], depth + 1) : [h[1]];
        if (!sub) return null;
        out.push(...sub);
        last = h.index + h[0].length;
      }
      if (last < inner.length) out.push(`\u0001${inner.slice(last)}\u0001`);
    } else if (o.startsWith('(') && depth < 4 && wholeCall(`x${o}`, /^x\(/) !== null) {
      const sub = segmentsOf(o.slice(1, -1), depth + 1);
      if (!sub) return null;
      out.push(...sub);
    } else out.push(o);
  }
  return out;
}

const aliasRe = (a) => new RegExp(`(?<![\\w$.])${a.replace(/\$/g, '\\$')}(?![\\w$])`);

function isTainted(segment, aliases) {
  if (segment.startsWith('\u0001')) return false;
  const code = stripStringsAndComments(segment);
  return REQUEST_DATA_RE.test(code) || aliases.some((a) => aliasRe(a).test(code));
}

/** The literal text of a segment (a quoted string or a static template chunk), or null for code. */
function literalText(seg) {
  if (seg.startsWith('\u0001')) return seg.slice(1, -1);
  return STRING_LITERAL_RE.test(seg) ? seg.slice(1, -1) : null;
}

/** Where, in the HTML built so far, does the next operand land? */
function htmlContext(prefix) {
  const script = Math.max(prefix.toLowerCase().lastIndexOf('<script'), prefix.toLowerCase().lastIndexOf('<style'));
  if (script !== -1 && !/<\/(?:script|style)/i.test(prefix.slice(script))) return 'script or style';
  const lt = prefix.lastIndexOf('<');
  if (lt > prefix.lastIndexOf('>')) {
    const tag = prefix.slice(lt);
    if (/=\s*(["'])[^"']*$/.test(tag)) return 'attribute value';
    return /=\s*[^"'\s>]*$/.test(tag) ? 'unquoted attribute' : 'tag';
  }
  return 'text';
}

/**
 * Is this whole operand a recognised neutraliser of the value it wraps, in
 * the context it lands in? An inline `.replace(/</g, '&lt;')` neutralises
 * element TEXT only: in an attribute, a script or an unquoted attribute it is
 * not enough.
 */
function isEscaped(segment, aliases, context = 'text') {
  let t = segment.trim();
  while (t.startsWith('(') && wholeCall(`x${t}`, /^x\(/) !== null) t = t.slice(1, -1).trim();
  for (let tail = SAFE_METHOD_TAIL_RE.exec(t); tail && !isTainted(tail[1], aliases); tail = SAFE_METHOD_TAIL_RE.exec(t)) t = t.slice(0, tail.index).trim();
  if (DIGITS_REPLACE_RE.test(t)) return true;
  if (HTML_REPLACE_RE.test(t)) return context === 'text';
  if (wholeCall(t, NUMERIC_CALL_RE) !== null) return true;
  const args = wholeCall(t, ESCAPER_START_RE);
  if (args === null) return false;
  const parts = splitTopLevel(args, ',');
  return !!parts && parts.slice(1).every((x) => !isTainted(x, aliases));
}

/** The content type last set on `obj` in `text`, or null. */
function typeIn(text, obj) {
  const o = obj.replace(/\$/g, '\\$');
  const res = [
    new RegExp(`(?:(?<![\\w$.])${o}\\s*|\\))\\.\\s*(?:type|contentType)\\s*\\(\\s*(['"\`])([^'"\`]*)\\1`, 'g'),
    new RegExp(`(?:(?<![\\w$.])${o}\\s*|\\))\\.\\s*(?:set|setHeader|header|writeHead)\\s*\\(\\s*['"\`]content-type['"\`]\\s*,\\s*(['"\`])([^'"\`]*)\\1`, 'gi'),
  ];
  let best = null;
  for (const re of res) {
    let m;
    while ((m = re.exec(text)) !== null) if (!best || m.index > best.at) best = { at: m.index, value: m[2] };
  }
  return best && best.value;
}

/**
 * Is the response unconditionally typed as non-HTML text? The LAST type set on
 * THIS response object, in the same block scope as the send (before it on the
 * line, or on an earlier line not inside a closed nested block and not in a
 * previous handler), decides. A type set in an `if`, on another object, in a
 * callback, or reset to html afterwards does not make the body safe.
 */
function plainTextResponse(lines, masked, i, sinkMatch) {
  const obj = sinkMatch[1];
  const here = typeIn((lines[i] || '').slice(0, sinkMatch.index + sinkMatch[0].length), obj);
  if (here !== null) return PLAIN_VALUE_RE.test(here);
  let depth = 0;
  for (let j = i - 1; j >= Math.max(0, i - MAX_BACK); j--) {
    let code = masked[j] || '';
    let raw = lines[j] || '';
    for (let prev = ''; prev !== code;) { prev = code; code = code.replace(/\{[^{}]*\}/g, (x) => ' '.repeat(x.length)); }
    for (let prev = ''; prev !== raw;) { prev = raw; raw = raw.replace(/\{[^{}]*\}/g, (x) => ' '.repeat(x.length)); }
    const opens = (code.match(/\{/g) || []).length;
    const closes = (code.match(/\}/g) || []).length;
    if (depth === 0 && opens > closes) return false; // the handler (or block) the send is in starts here
    if (depth === 0 && closes === 0) {
      const v = typeIn(raw, obj);
      if (v !== null) return PLAIN_VALUE_RE.test(v);
    }
    depth = Math.max(0, depth + closes - opens);
  }
  return false;
}

/** Does the argument put an HTML tag in a string literal? */
function carriesHtml(raw, code) {
  return [...raw.matchAll(/<[A-Za-z!/]/g)].some((m) => code[m.index] !== raw[m.index]);
}

/** Right-hand sides assigned to `name` in the lines before the sink. */
function assignedValues(lines, masked, sinkIdx, name) {
  const re = new RegExp(`(?<![\\w$.])${name.replace(/\$/g, '\\$')}\\s*\\+?=(?![=>])\\s*([^;]*?)\\s*;?\\s*$`);
  const out = [];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const m = re.exec(masked[j] || '');
    if (m) out.push({ raw: (lines[j] || '').slice(m.index + m[0].match(/^[^=]*=(?![=>])\s*/)[0].length).replace(/;\s*$/, ''), code: m[1] });
  }
  return out;
}

/**
 * @returns {{line: number}[]} sinks where request data reaches an HTML
 *   response body unescaped. `res.send('Hello ' + req.query.name)` fires too:
 *   Express answers a string body as text/html unless the response is typed
 *   otherwise, so a tag-less greeting still carries script.
 */
function findReflectedXss(lines, masked) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const m = RES_SINK_RE.exec(masked[i] || '');
    if (!m) continue;
    const arg = callArguments(lines, masked, i, m.index + m[0].length - 1);
    if (!arg || plainTextResponse(lines, masked, i, m)) continue;
    const parts = [arg];
    if (/^[A-Za-z_$][\w$]*$/.test(arg.raw.trim())) parts.push(...assignedValues(lines, masked, i, arg.raw.trim()));
    if (!parts.some((p) => carriesHtml(p.raw, p.code)) && !(/\bsend\s*\($/.test(m[0]) && /['"`]/.test(arg.raw) && /\+|\$\{/.test(arg.code))) continue;
    const aliases = requestAliases(masked, i);
    const bad = parts.map((p) => unescapedSegment(p.raw, aliases)).find(Boolean);
    if (bad) hits.push({ line: i + 1, context: bad.context });
  }
  return hits;
}

/** The first request-derived piece of `raw` that is not neutralised for where it lands, or null. */
function unescapedSegment(raw, aliases) {
  const segments = segmentsOf(raw);
  if (!segments) return null;
  let prefix = '';
  for (const seg of segments) {
    const text = literalText(seg);
    if (text !== null) { prefix += text; continue; }
    const context = htmlContext(prefix);
    prefix += '\u0000';
    if (isTainted(seg, aliases) && !isEscaped(seg, aliases, context)) return { seg, context };
  }
  return null;
}

/** Names bound to a string literal: `const SECRET = 'literal'`. */
function literalConstants(lines) {
  const out = new Map();
  for (const l of lines) {
    const m = /\bconst\s+([A-Za-z_$][\w$]*)\s*=\s*(['"`])(?=.)(.*?)\2\s*;?\s*(?:\/\/.*)?$/.exec(l);
    if (m && !m[3].includes('${')) out.set(m[1], `${m[2]}${m[3]}${m[2]}`);
  }
  return out;
}

/** `sign`/`verify` imported by name from jsonwebtoken (aliases included). */
function importedJwtCalls(lines) {
  const text = lines.join('\n');
  const names = [];
  const re = /\{([^}]*)\}\s*=\s*require\(\s*['"]jsonwebtoken['"]\s*\)|import\s*\{([^}]*)\}\s*from\s*['"]jsonwebtoken['"]/g;
  let m;
  while ((m = re.exec(text)) !== null) {
    for (const part of (m[1] || m[2]).split(',')) {
      const [orig, alias] = part.split(/:|\bas\b/).map((x) => x.trim());
      if (/^(?:sign|verify)$/.test(orig)) names.push(alias || orig);
    }
  }
  return names;
}

function secretIsLiteral(secret, consts) {
  if (PUBLIC_PEM_RE.test(secret)) return false;
  if (STRING_LITERAL_RE.test(secret) || /^`[^`$]+`$/.test(secret)) return true;
  if (/^[A-Za-z_$][\w$]*$/.test(secret) && consts.has(secret)) return !PUBLIC_PEM_RE.test(consts.get(secret));
  const ops = secret.includes('+') ? splitTopLevel(secret, '+') : null;
  return !!ops && ops.length > 1 && ops.every((o) => STRING_LITERAL_RE.test(o.trim()));
}

/**
 * @returns {{line: number}[]} jwt.sign/verify calls whose secret argument is a
 *   string literal, a concatenation of literals, or a constant holding one. A
 *   PEM PUBLIC KEY / CERTIFICATE literal is a verification key, not a secret.
 */
function findHardcodedJwtSecret(lines, masked) {
  const hits = [];
  const named = importedJwtCalls(lines);
  const bareRe = named.length ? new RegExp(`(?<![\\w$.])(?:${named.join('|')})\\s*\\(`) : null;
  const consts = literalConstants(lines);
  for (let i = 0; i < lines.length; i++) {
    const code = masked[i] || '';
    const m = JWT_CALL_RE.exec(code) || (bareRe && bareRe.exec(code));
    if (!m) continue;
    const arg = callArguments(lines, masked, i, m.index + m[0].length - 1);
    const parts = arg && splitTopLevel(arg.raw, ',');
    const secret = parts && parts[1] && parts[1].trim();
    if (secret && secretIsLiteral(secret, consts)) hits.push({ line: i + 1 });
  }
  return hits;
}

const SQL_START_RE = /^['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b/i;
const SQL_CALL_RE = /\b(?:query|execute|raw)\s*\(/;
const SQL_ASSIGN_RE = /(?<![\w$])\$*([A-Za-z_][\w$]*)\s*=(?!=)\s*(['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^;]*)/i;
const SQL_ESCAPED_RE = /\.\s*escape(?:Id|Literal|Identifier)?\s*\(|(?<![\w$.])escape(?:Id|Literal|Identifier)?\s*\(/;
const SQL_FLOW_LINES = 15;
// A same-file helper whose body coerces to a number or escapes is a real wrapper; its NAME proves nothing.
const SQL_NEUTRALISER_BODY_RE = /\b(?:Number|parseInt|parseFloat|BigInt)\s*\(|\bescape(?:Id|Literal|Identifier)?\s*\(/;

/** Variables built by concatenating request data (a WHERE fragment to append later). */
function concatenatedTaint(lines, masked, sinkIdx, aliases) {
  const names = [];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const m = /(?:(?<![\w$])|(?<=\w)(?=\s))(?!(?<=\s)\s)(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*\+?=(?![=>])([^;]*);?$/.exec(stripStatementEnd(masked[j] || ''));
    if (!m || !/\+|\$\{/.test(m[2])) continue;
    const raw = (lines[j] || '').slice(m.index + m[0].match(/^[^=]*=(?![=>])\s*/)[0].length).replace(/;\s*$/, '');
    const segs = segmentsOf(raw);
    if (segs && segs.length > 1 && segs.some((s) => isTainted(s, aliases) && !sqlNeutral(s, lines, masked))) names.push(m[1]);
  }
  return names;
}

/**
 * Is this SQL operand provably numeric or escaped for SQL: a numeric coercion,
 * a digits-only replace, the SQL escaper set, or a same-file helper whose body
 * does one of those. HTML escapers and name-matched validators are not SQL
 * neutralisers.
 */
function sqlNeutral(op, lines, masked) {
  const t = op.trim();
  return DIGITS_REPLACE_RE.test(t) || wholeCall(t, NUMERIC_CALL_RE) !== null || SQL_ESCAPED_RE.test(t) || provenSqlWrapper(t, lines, masked);
}

/** Is this operand one call of a same-file helper that provably coerces to a number or escapes? */
function provenSqlWrapper(op, lines, masked) {
  const name = (/^([A-Za-z_$][\w$]*)\s*\(/.exec(op.trim()) || [])[1];
  if (!name || wholeCall(op.trim(), /^[A-Za-z_$][\w$]*\s*\(/) === null) return false;
  const def = functionDefs(masked, lines).get(name);
  return !!def && SQL_NEUTRALISER_BODY_RE.test(def.body);
}

/** Variables assigned the result of a call on request data that is NOT a proven numeric / escaping wrapper. */
function passThroughCalls(lines, masked, sinkIdx, aliases) {
  const names = [];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const m = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([A-Za-z_$][\w$.]*\s*\([^;]*)\s*;?\s*$/.exec(masked[j] || '');
    if (!m) continue;
    const raw = (lines[j] || '').slice(m.index + m[0].match(/^[^=]*=\s*/)[0].length).replace(/;\s*$/, '');
    if (wholeCall(raw.trim(), /^[A-Za-z_$][\w$.]*\s*\(/) === null) continue;
    if (isTainted(raw, aliases) && !sqlNeutral(raw, lines, masked)) names.push(m[1]);
  }
  return names;
}

/** `"SELECT … " + <request data> …`: a concatenation, not a parameter list. */
function sqlConcatIsTainted(expr, aliases, narrow, lines, masked) {
  const operands = splitTopLevel(String(expr).trim(), '+');
  if (!operands || operands.length < 2 || !SQL_START_RE.test(operands[0])) return false;
  return operands.slice(1).some((op) => !STRING_LITERAL_RE.test(op) && isTainted(op, aliases)
    && !sqlNeutral(op, lines, masked) && !narrow(op));
}

/**
 * SQL built by string concatenation with request data, either as the first
 * argument of query/execute/raw or in a variable that reaches one within a
 * few lines, including a tainted WHERE fragment held in a variable. A literal
 * first argument with a parameter list stays quiet, as does a column name
 * narrowed by a `switch` whose default exits.
 *
 * @returns {{line: number}[]}
 */
function findSqlConcatInjection(lines, masked) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const code = masked[i] || '';
    const call = SQL_CALL_RE.exec(code);
    const assign = SQL_ASSIGN_RE.exec(lines[i] || '');
    if (!call && !assign) continue;
    const base = requestAliases(masked, i);
    const withConcat = [...base, ...concatenatedTaint(lines, masked, i, base)];
    const aliases = [...withConcat, ...passThroughCalls(lines, masked, i, withConcat)];
    const narrow = (op) => narrowedBySwitch(lines, masked, i, [op.trim(), ...aliases.filter((a) => aliasRe(a).test(op))]);
    const arg = call && callArguments(lines, masked, i, call.index + call[0].length - 1);
    const first = arg && splitTopLevel(arg.raw, ',');
    if (first && first[0] && sqlConcatIsTainted(first[0], aliases, narrow, lines, masked)) { hits.push({ line: i + 1 }); continue; }
    if (!assign || /^\s*$/.test(code.slice(assign.index, assign.index + 1))) continue;
    const flows = new RegExp(`${SQL_CALL_RE.source}\\s*${assign[1].replace(/\$/g, '\\$')}\\b`);
    if (sqlConcatIsTainted(assign[2], aliases, narrow, lines, masked) && masked.slice(i, i + SQL_FLOW_LINES).some((l) => flows.test(l))) hits.push({ line: i + 1 });
  }
  return hits;
}

module.exports = { findReflectedXss, findHardcodedJwtSecret, findSqlConcatInjection, REQUEST_DATA_RE, SQL_ASSIGN_RE };
