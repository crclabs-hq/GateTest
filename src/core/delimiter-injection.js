'use strict';
/**
 * Delimiter injection (CWE-93 / CWE-113): a value the client sent, written
 * into a line- or field-delimited sink with no CR/LF escaping. UnrealIRCd
 * (2026): an unescaped echoed tag let a client end the line and start its own
 * command. The same shape forges an SMTP/IRC/Redis command, a second response
 * header, an SSE event or a CSV row.
 *
 * Rule `injection:delimiter`. Both ends in ONE function, by evidence:
 *
 *   source  a request-derived name or the `req.<part>.<field>` expression: the
 *           ONE definition in src/core/log-injection.js (`requestSources`);
 *   sink    (a) `<x>.write|sendLine|writeLine(...)` or `fs.appendFile(Sync)(path, ...)`
 *               whose argument writes a line terminator (`\r\n`, `\n`, `\r`)
 *               next to the value: the protocol or row is line-delimited;
 *           (b) `<x>.setHeader(name, value)` / `<x>.header(name, value)`;
 *           (c) `<x>.writeHead(status, { Name: value })`.
 *
 * Not reported: the value wrapped in any call (`.replace(/[\r\n]/g, '')`,
 * `encodeURIComponent(v)`, `JSON.stringify(v)`, `String(v).split(...)` are the
 * author's encoding); a value re-bound, regex-tested or validator-called first;
 * a constant string; a sink with no terminator literal in its argument.
 *
 * Doctrine 16: unmeasured, so the caller ships it at WARNING; it blocks only
 * after judged corpus precision earns it.
 * Pure: text in, findings out. The caller decides file scope.
 */

const { maskSource } = require('./source-strip');
const { findFunctions } = require('./js-functions');
const { lineOf } = require('./password-rules');
const { carriesRaw, requestSources, neutralisedBetween, argsAt, DIRECT_RE } = require('./log-injection');

const LINE_SINK_RE = /\.\s*(write|sendLine|writeLine|appendFile|appendFileSync)\s*\(/g;
const HEADER_SINK_RE = /\.\s*(setHeader|header|writeHead)\s*\(/g;
const TERMINATOR_RE = /\\[rn]/;

/** Raw (unmasked) argument texts, split where the masked list splits. */
function rawArgs(text, masked, open) {
  const parts = argsAt(masked, open);
  if (!parts) return null;
  const out = [];
  let at = open;
  for (const p of parts) { out.push(text.slice(at, at + p.length)); at += p.length + 1; }
  return { masked: parts, raw: out };
}

const flat = (a) => a.replace(/[\w$.]+\s*\([^()]*\)/g, ' CALL ');

/** Does masked argument `a` carry source `s` (or the request field itself) raw? */
function carries(a, s) {
  if (s) return carriesRaw(a, s.name);
  return DIRECT_RE.test(flat(a));
}

/** The property values of a masked object-literal argument. */
function objectValues(a) {
  const body = a.replace(/^\s*\{/, '').replace(/\}\s*$/, '');
  return (argsAt(`${body})`, 0) || []).map((p) => p.slice(p.indexOf(':') + 1));
}

function sinkValues(kind, name, args) {
  if (kind === 'line') {
    const i = name.startsWith('append') ? 1 : 0;
    return args.masked[i] !== undefined && TERMINATOR_RE.test(args.raw[i]) ? [args.masked[i]] : [];
  }
  if (name === 'writeHead') return args.masked.slice(1).flatMap(objectValues);
  return args.masked.length >= 2 ? [args.masked[1]] : [];
}

/**
 * Every delimited-sink call in `raw` that writes a request value unencoded.
 * @returns {Array<{line: number, name: string, part: string|null, sink: string, message: string, fix: string}>}
 */
function findDelimiterInjection(raw) {
  const text = String(raw);
  if (!/\b(?:req|request)\.(?:body|query|params|headers|cookies)\b/.test(text)) return [];
  const masked = maskSource(text);
  const fns = findFunctions(masked);
  const sources = requestSources(masked, fns);
  const out = [];
  const seen = new Set();
  for (const [re, kind] of [[LINE_SINK_RE, 'line'], [HEADER_SINK_RE, 'header']]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(masked)) !== null) {
      const args = rawArgs(text, masked, m.index + m[0].length);
      if (!args) continue;
      const values = sinkValues(kind, m[1], args);
      if (!values.length) continue;
      const line = lineOf(text, m.index);
      if (seen.has(line)) continue;
      let hit = null;
      if (values.some((v) => carries(v, null))) hit = { label: 'the request field', part: (DIRECT_RE.exec(flat(values.join(' '))) || [])[1] || null };
      for (const s of sources) {
        if (hit) break;
        if (m.index < s.at || m.index > s.fn.bodyEnd) continue;
        if (neutralisedBetween(masked.slice(s.at, m.index), s.name)) continue;
        if (values.some((v) => carries(v, s))) hit = { label: `\`${s.name}\``, part: s.part };
      }
      if (!hit) continue;
      seen.add(line);
      out.push({
        line, name: hit.label, part: hit.part, sink: m[1],
        message: `${hit.label} comes from the request and is written unescaped by \`${m[1]}(...)\`, a line- or field-delimited sink: a CR/LF in it ends the line or header and injects a new one (CWE-93/113 delimiter injection)`,
        fix: 'Strip CR/LF (and the field delimiter) before writing: `String(v).replace(/[\\r\\n]/g, "")`, `encodeURIComponent(v)` for a header value, or quote and escape the CSV field.',
      });
    }
  }
  return out.sort((a, b) => a.line - b.line);
}

module.exports = { findDelimiterInjection };
