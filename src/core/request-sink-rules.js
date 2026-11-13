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
const { unwrapValue, narrowedBySwitch } = require('./guard-coverage');

/**
 * Request-data expressions that taint a sink: the ONE definition imported by
 * security.js's path-traversal, prototype-pollution and XSS rules. Headers,
 * cookies and the URL are attacker-controlled exactly like the body.
 */
const REQUEST_DATA_RE = /\b(?:req|request|ctx|event)\s*\.\s*(?:body|query|params|payload|headers|cookies|signedCookies|url|originalUrl)(?:\s*\.\s*[\w$]+)*/;
const REQUEST_ONLY_RE = new RegExp(`^${REQUEST_DATA_RE.source}$`);

const MAX_SPAN = 6;
const MAX_BACK = 40;
const RES_SINK_RE = /\b(?:res|response)\b(?:\s*\.\s*[A-Za-z]+\s*\([^()]*\))*\s*\.\s*(?:send|write|end)\s*\(/;
const JWT_CALL_RE = /\b(?:jwt|jsonwebtoken|jsonWebToken)\s*\.\s*(?:sign|verify)\s*\(/;
const NUMERIC_CALL_RE = /^(?:Number|parseInt|parseFloat|Boolean)\s*\(/;
const ESCAPER_START_RE = new RegExp(`^(?:${ESCAPER.source})`);
const HTML_REPLACE_RE = /\.replace\(\s*\/[^/\n]*<[^/\n]*\/[a-z]*\s*,\s*(['"`])&(?:lt|#0*60|#x0*3c);\1\s*\)/i;
const DIGITS_REPLACE_RE = /\.replace\(\s*\/(?:\\D|\[\^0-9\]|\[\^\\d\])\/g\s*,\s*(['"`])\1\s*\)/;
const PLAIN_TYPE_RE = /(?:setHeader|set|header|type|contentType)\s*\(\s*['"`](?:content-type['"`]\s*,\s*['"`])?(?:text\/plain|txt)\b/i;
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

const aliasIndexCache = new WeakMap();

/** Every `{name, line}` in the file that holds request data (computed once per file). */
function aliasIndex(masked) {
  let index = aliasIndexCache.get(masked);
  if (index) return index;
  index = [];
  for (let j = 0; j < masked.length; j++) {
    const line = masked[j] || '';
    if (!line.includes('=')) continue;
    const plain = line.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*(?::[^=]+)?=\s*([^;]*?)\s*;?\s*$/);
    if (plain && REQUEST_ONLY_RE.test(unwrapValue(plain[2]))) index.push({ name: plain[1], line: j });
    const destructured = line.match(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([^;]*?)\s*;?\s*$/);
    if (destructured && REQUEST_ONLY_RE.test(unwrapValue(destructured[2]))) {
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
      for (const h of o.matchAll(/\$\{([^{}]*)\}/g)) {
        const sub = depth < 4 ? segmentsOf(h[1], depth + 1) : [h[1]];
        if (!sub) return null;
        out.push(...sub);
      }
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
  const code = stripStringsAndComments(segment);
  return REQUEST_DATA_RE.test(code) || aliases.some((a) => aliasRe(a).test(code));
}

/** Is this whole operand a recognised neutraliser of the value it wraps? */
function isEscaped(segment, aliases) {
  let t = segment.trim();
  while (t.startsWith('(') && wholeCall(`x${t}`, /^x\(/) !== null) t = t.slice(1, -1).trim();
  if (HTML_REPLACE_RE.test(t) || DIGITS_REPLACE_RE.test(t)) return true;
  const numeric = wholeCall(t, NUMERIC_CALL_RE);
  if (numeric !== null) return true;
  const args = wholeCall(t, ESCAPER_START_RE);
  if (args === null) return false;
  const parts = splitTopLevel(args, ',');
  return !!parts && parts.slice(1).every((a) => !isTainted(a, aliases));
}

/** Is the response explicitly typed as non-HTML text? */
function plainTextResponse(lines, masked, i) {
  if (PLAIN_TYPE_RE.test(lines[i] || '')) return true;
  let depth = 0;
  for (let j = i - 1; j >= Math.max(0, i - 15); j--) {
    const code = masked[j] || '';
    for (let k = code.length - 1; k >= 0; k--) {
      if (code[k] === '}') depth++;
      else if (code[k] === '{' && --depth < 0) return false;
    }
    if (PLAIN_TYPE_RE.test(lines[j] || '')) return true;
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
    if (!arg || plainTextResponse(lines, masked, i)) continue;
    const parts = [arg];
    if (/^[A-Za-z_$][\w$]*$/.test(arg.raw.trim())) parts.push(...assignedValues(lines, masked, i, arg.raw.trim()));
    if (!parts.some((p) => carriesHtml(p.raw, p.code)) && !(/\bsend\s*\($/.test(m[0]) && /['"`]/.test(arg.raw) && /\+|\$\{/.test(arg.code))) continue;
    const aliases = requestAliases(masked, i);
    const bad = parts.some((p) => {
      const segments = segmentsOf(p.raw);
      return segments && segments.some((s) => isTainted(s, aliases) && !isEscaped(s, aliases));
    });
    if (bad) hits.push({ line: i + 1 });
  }
  return hits;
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
const SQL_ASSIGN_RE = /\b([A-Za-z_$][\w$]*)\s*=(?!=)\s*(['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE|WITH)\b[^;]*)/i;
const SQL_ESCAPED_RE = /\.\s*escape(?:Id|Literal|Identifier)?\s*\(|(?<![\w$.])escape(?:Id|Literal|Identifier)?\s*\(/;
const SQL_FLOW_LINES = 15;
// A named validator/sanitiser wrapped around the whole operand.
const SQL_VALIDATOR_RE = /^(?:\w+\.)?(?:validate|sanitize|sanitise|assert|verify)\w*\s*\(/i;

/** Variables built by concatenating request data (a WHERE fragment to append later). */
function concatenatedTaint(lines, masked, sinkIdx, aliases) {
  const names = [];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const m = /\b(?:const|let|var)?\s*([A-Za-z_$][\w$]*)\s*\+?=(?![=>])\s*([^;]*?)\s*;?\s*$/.exec(masked[j] || '');
    if (!m || !/\+|\$\{/.test(m[2])) continue;
    const raw = (lines[j] || '').slice(m.index + m[0].match(/^[^=]*=(?![=>])\s*/)[0].length).replace(/;\s*$/, '');
    const segs = segmentsOf(raw);
    if (segs && segs.length > 1 && segs.some((s) => isTainted(s, aliases) && !isEscaped(s, aliases))) names.push(m[1]);
  }
  return names;
}

/** `"SELECT … " + <request data> …`: a concatenation, not a parameter list. */
function sqlConcatIsTainted(expr, aliases, narrow) {
  const operands = splitTopLevel(String(expr).trim(), '+');
  if (!operands || operands.length < 2 || !SQL_START_RE.test(operands[0])) return false;
  return operands.slice(1).some((op) => !STRING_LITERAL_RE.test(op) && isTainted(op, aliases)
    && !isEscaped(op, aliases) && !SQL_ESCAPED_RE.test(op) && wholeCall(op.trim(), SQL_VALIDATOR_RE) === null && !narrow(op));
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
    const aliases = [...base, ...concatenatedTaint(lines, masked, i, base)];
    const narrow = (op) => narrowedBySwitch(lines, masked, i, [op.trim(), ...aliases.filter((a) => aliasRe(a).test(op))]);
    const arg = call && callArguments(lines, masked, i, call.index + call[0].length - 1);
    const first = arg && splitTopLevel(arg.raw, ',');
    if (first && first[0] && sqlConcatIsTainted(first[0], aliases, narrow)) { hits.push({ line: i + 1 }); continue; }
    if (!assign || /^\s*$/.test(code.slice(assign.index, assign.index + 1))) continue;
    const flows = new RegExp(`${SQL_CALL_RE.source}\\s*${assign[1].replace(/\$/g, '\\$')}\\b`);
    if (sqlConcatIsTainted(assign[2], aliases, narrow) && masked.slice(i, i + SQL_FLOW_LINES).some((l) => flows.test(l))) hits.push({ line: i + 1 });
  }
  return hits;
}

module.exports = { findReflectedXss, findHardcodedJwtSecret, findSqlConcatInjection, REQUEST_DATA_RE };
