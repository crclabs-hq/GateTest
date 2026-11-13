'use strict';
/**
 * Two request-data sink rules for security.js, kept out of the 2,000-line
 * module: reflected XSS through res.send/write/end, and a hard-coded JWT
 * signing/verification secret. Pure functions over `lines` (raw) and `masked`
 * (BaseModule._maskedLines: strings blanked, comments removed, offsets kept).
 *
 *   findReflectedXss        res.send("<div>" + req.query.x + "</div>")
 *   findHardcodedJwtSecret  jwt.sign(payload, 'secret123')
 *
 * A reflected value is clean when it is wrapped in a recognised escaper. The
 * escaper list has one home (src/core/inner-html-safety.js); this file asks
 * `innerHtmlAssignmentIsSafe` about each tainted operand rather than keeping
 * a second list.
 */

const { innerHtmlAssignmentIsSafe, splitTopLevel } = require('./inner-html-safety');
const { stripStringsAndComments } = require('./source-strip');

/** Request-data expressions that taint a sink (also imported by security.js). */
const REQUEST_DATA_RE = /\b(?:req|request|ctx|event)\s*\.\s*(?:body|query|params|payload)(?:\s*\.\s*[\w$]+)*/;

const MAX_SPAN = 6;
const MAX_BACK = 40;
const RES_SINK_RE = /\b(?:res|response)\b(?:\s*\.\s*[A-Za-z]+\s*\([^()]*\))*\s*\.\s*(?:send|write|end)\s*\(/;
const JWT_CALL_RE = /\b(?:jwt|jsonwebtoken|jsonWebToken)\s*\.\s*(?:sign|verify)\s*\(/;
// A number cannot open a tag.
const NUMERIC_RE = /^(?:Number|parseInt|parseFloat|Boolean)\s*\([\s\S]*\)$/;
const STRING_LITERAL_RE = /^(['"])(?=[\s\S])(?:(?!\1)[^\\\n]|\\.)+\1$/;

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

/** Names that hold request data: `const n = req.query.n`, `const { a, b } = req.body`. */
function requestAliases(masked, sinkIdx) {
  const names = [];
  for (let j = Math.max(0, sinkIdx - MAX_BACK); j < sinkIdx; j++) {
    const line = masked[j] || '';
    const plain = line.match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*([^;]*?)\s*;?\s*$/);
    if (plain && new RegExp(`^${REQUEST_DATA_RE.source}$`).test(plain[2])) names.push(plain[1]);
    const destructured = line.match(/\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*([^;]*?)\s*;?\s*$/);
    if (destructured && new RegExp(`^${REQUEST_DATA_RE.source}$`).test(destructured[2])) {
      for (const part of destructured[1].split(',')) {
        const name = part.split(':').pop().split('=')[0].trim();
        if (/^[A-Za-z_$][\w$]*$/.test(name)) names.push(name);
      }
    }
  }
  return names;
}

/** Dynamic pieces of a concatenation or template literal, as raw text. */
function dynamicSegments(argRaw) {
  const text = argRaw.trim();
  if (text.startsWith('`')) return [...text.matchAll(/\$\{([^{}]*)\}/g)].map((m) => m[1]);
  return splitTopLevel(text, '+');
}

const isTainted = (segment, aliases) => {
  const code = stripStringsAndComments(segment);
  return REQUEST_DATA_RE.test(code) || aliases.some((a) => new RegExp(`(?<![\\w$.])${a.replace(/\$/g, '\\$')}(?![\\w$])`).test(code));
};

const isEscaped = (segment) => NUMERIC_RE.test(segment.trim())
  || innerHtmlAssignmentIsSafe(`x.innerHTML = ${segment.trim()};`, [], 0);

/** Does the argument put an HTML tag in a string literal? */
function carriesHtml(arg) {
  return [...arg.raw.matchAll(/<[A-Za-z!/]/g)].some((m) => arg.code[m.index] !== arg.raw[m.index]);
}

/**
 * @returns {{line: number}[]} sinks where request data reaches an HTML
 *   response body unescaped
 */
function findReflectedXss(lines, masked) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const m = RES_SINK_RE.exec(masked[i] || '');
    if (!m) continue;
    const arg = callArguments(lines, masked, i, m.index + m[0].length - 1);
    if (!arg || !carriesHtml(arg)) continue;
    const segments = dynamicSegments(arg.raw);
    if (!segments) continue; // unparseable: not judged
    const aliases = requestAliases(masked, i);
    if (segments.some((s) => isTainted(s, aliases) && !isEscaped(s))) hits.push({ line: i + 1 });
  }
  return hits;
}

/**
 * @returns {{line: number}[]} jwt.sign/verify calls whose secret argument is a
 *   string literal
 */
function findHardcodedJwtSecret(lines, masked) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const m = JWT_CALL_RE.exec(masked[i] || '');
    if (!m) continue;
    const arg = callArguments(lines, masked, i, m.index + m[0].length - 1);
    const parts = arg && splitTopLevel(arg.raw, ',');
    const secret = parts && parts[1];
    if (secret && (STRING_LITERAL_RE.test(secret) || /^`[^`$]+`$/.test(secret))) hits.push({ line: i + 1 });
  }
  return hits;
}

const SQL_START_RE = /^['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b/i;
const SQL_CALL_RE = /\b(?:query|execute|raw)\s*\(/;
const SQL_ASSIGN_RE = /\b([A-Za-z_$][\w$]*)\s*=(?!=)\s*(['"`]\s*(?:SELECT|INSERT|UPDATE|DELETE)\b[^;]*)/i;
const SQL_ESCAPED_RE = /\.\s*escape(?:Id)?\s*\(|\bescape(?:Id)?\s*\(/;
const SQL_FLOW_LINES = 15;

/** `"SELECT … " + <request data> …`: a concatenation, not a parameter list. */
function sqlConcatIsTainted(expr, aliases) {
  const operands = splitTopLevel(String(expr).trim(), '+');
  if (!operands || operands.length < 2 || !SQL_START_RE.test(operands[0])) return false;
  return operands.slice(1).some((op) => !STRING_LITERAL_RE.test(op) && isTainted(op, aliases)
    && !NUMERIC_RE.test(op) && !SQL_ESCAPED_RE.test(op));
}

/**
 * SQL built by string concatenation with request data, either as the first
 * argument of query/execute/raw or in a variable that reaches one within a
 * few lines. A literal first argument with a parameter list stays quiet.
 *
 * @returns {{line: number}[]}
 */
function findSqlConcatInjection(lines, masked) {
  const hits = [];
  for (let i = 0; i < lines.length; i++) {
    const code = masked[i] || '';
    const aliases = () => requestAliases(masked, i);
    const call = SQL_CALL_RE.exec(code);
    const arg = call && callArguments(lines, masked, i, call.index + call[0].length - 1);
    const first = arg && splitTopLevel(arg.raw, ',');
    if (first && first[0] && sqlConcatIsTainted(first[0], aliases())) { hits.push({ line: i + 1 }); continue; }
    const assign = SQL_ASSIGN_RE.exec(lines[i] || '');
    if (!assign || /^\s*$/.test(code.slice(assign.index, assign.index + 1))) continue;
    const flows = new RegExp(`${SQL_CALL_RE.source}\\s*${assign[1].replace(/\$/g, '\\$')}\\b`);
    if (sqlConcatIsTainted(assign[2], aliases()) && masked.slice(i, i + SQL_FLOW_LINES).some((l) => flows.test(l))) hits.push({ line: i + 1 });
  }
  return hits;
}

module.exports = { findReflectedXss, findHardcodedJwtSecret, findSqlConcatInjection, REQUEST_DATA_RE };
