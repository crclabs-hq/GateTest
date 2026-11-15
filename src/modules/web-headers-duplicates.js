'use strict';

/**
 * live-duplicate-header-value (issue 21430): a single-value response header
 * that arrives as two or more values. fetch() joins repeated header lines
 * with ", ", Node's http hands a plain-object caller an array, and a plain
 * object can even carry two differently-cased keys, so every shape is read
 * as a list of LINES, each line split by the header's own grammar.
 *
 * Deliberately NOT in the table: Content-Security-Policy (several policies
 * are legal), Vary, Cache-Control, Accept-*, Link, Set-Cookie and
 * Permissions-Policy (all list-valued). Out of scope: space-separated
 * doubles (`DENY SAMEORIGIN`), which no client treats as a list.
 *
 * Splitting rule (all headers): a comma splits only when it is outside a
 * double-quoted string AND what follows it is a plausible START of that
 * header's value (`start`). A comma inside a URL-valued parameter
 * (`report=https://h/r?x=1,2`) never splits.
 */

const same = (s) => () => s;
const hstsEffect = ({ lines }) => (lines > 1
  ? 'only the first policy counts (RFC 6797), so the other layer\'s policy is dropped'
  : 'a comma-joined value may be invalid as a whole and ignored, which switches HSTS off');
const listInvalid = 'a value list is invalid, so the policy is ignored';
const corsReject = 'browsers reject a multi-value Access-Control-Allow-Origin, so cross-origin requests fail';

// header -> { start, sameEffect, diffEffect }: the one table.
const SINGLE_VALUE_HEADERS = {
  'x-content-type-options': {
    start: /^nosniff\s*(?:,|$)/i,
    sameEffect: same('browsers accept the repeat; it shows two layers both set the header'),
    diffEffect: ({ parts }) => (/^nosniff$/i.test(parts[0])
      ? 'browsers read only the first value, so nosniff still applies but the rest is ignored'
      : 'browsers read only the first value, which is not nosniff, so nosniff protection is off'),
  },
  'x-frame-options': {
    start: /^(?:deny|sameorigin|allow-from\b)/i,
    sameEffect: same('two layers set it; one of them should own it'),
    diffEffect: same('browsers treat conflicting values as DENY, so the page cannot be framed even by the sites you meant to allow'),
  },
  'strict-transport-security': {
    start: /^(?:max-age\s*=|includesubdomains\b|preload\b)/i,
    sameEffect: hstsEffect,
    diffEffect: hstsEffect,
  },
  'referrer-policy': {
    start: /^(?:no-referrer(?:-when-downgrade)?|origin(?:-when-cross-origin)?|same-origin|strict-origin(?:-when-cross-origin)?|unsafe-url)\s*(?:,|$)/i,
    sameEffect: same('a repeat adds nothing; it shows two layers both set the header'),
    diffEffect: same('sent as separate header lines; browsers combine them and the last recognised policy wins'),
  },
  'access-control-allow-origin': {
    start: /^(?:\*|null|[a-z][a-z0-9+.-]*:\/\/)/i,
    sameEffect: same(corsReject),
    diffEffect: same(corsReject),
  },
  'access-control-allow-credentials': {
    start: /^true\b/i,
    sameEffect: same('only the exact value "true" is valid, so a doubled value is rejected'),
    diffEffect: same('only the exact value "true" is valid, so a doubled value is rejected'),
  },
  'cross-origin-opener-policy': {
    start: /^(?:unsafe-none|same-origin(?:-allow-popups)?|noopener-allow-popups)\b/i,
    sameEffect: same(listInvalid),
    diffEffect: same(listInvalid),
  },
  'cross-origin-embedder-policy': {
    start: /^(?:unsafe-none|require-corp|credentialless)\b/i,
    sameEffect: same(listInvalid),
    diffEffect: same(listInvalid),
  },
  'cross-origin-resource-policy': {
    start: /^(?:same-site|same-origin|cross-origin)\b/i,
    sameEffect: same(listInvalid),
    diffEffect: same(listInvalid),
  },
  'x-xss-protection': {
    start: /^[01]\b/,
    sameEffect: same('modern browsers ignore the header; the repeat only shows two layers set it'),
    diffEffect: same('modern browsers ignore the header; the conflict only shows two layers set it'),
  },
  'content-type': {
    start: /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+*-]+/i,
    sameEffect: same('browsers use the last parseable value, which is identical here; other clients differ'),
    diffEffect: same('browsers use the last parseable value; other clients differ'),
  },
  'x-dns-prefetch-control': {
    start: /^(?:on|off)\b/i,
    sameEffect: same('a value list is invalid, so clients differ on which part they honour'),
    diffEffect: same('a value list is invalid, so clients differ on which part they honour'),
  },
};

const ERROR_ON_ANY_DUPLICATE = new Set(['access-control-allow-origin']);
const ERROR_ON_DIFFERENT = new Set(['x-frame-options']);
// Inside an unquoted URL-valued parameter: `report=https://h/r?x=1`
const IN_URL_PARAM = /=\s*[^\s;]*:\/\/[^\s;]*$/;

/** Split one line on commas that are outside quotes, not inside a URL
 *  parameter, and followed by a plausible start of this header's value. */
function splitByGrammar(value, start) {
  const parts = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && quoted) { cur += ch + (value[i + 1] || ''); i += 1; continue; }
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) {
      const rest = value.slice(i + 1);
      const urlComma = IN_URL_PARAM.test(cur) && !/^\s/.test(rest);
      if (!urlComma && start.test(rest.trimStart())) { parts.push(cur); cur = ''; continue; }
    }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** Every raw line of one header, from a Headers-like or a plain object
 *  (all case-variant keys, array values flattened). Null/empty dropped. */
function rawLines(headers, name) {
  if (!headers) return [];
  let raw = [];
  if (typeof headers.get === 'function') raw = [headers.get(name)];
  else {
    for (const k of Object.keys(headers)) {
      if (k.toLowerCase() === name) raw.push(...[].concat(headers[k]));
    }
  }
  return raw.filter((v) => v !== null && v !== undefined).map((v) => String(v).trim()).filter(Boolean);
}

/** Referrer-Policy on ONE line: only adjacent identical tokens, or the
 *  whole value one token repeated, are a defect (a fallback list is legal). */
function referrerRepeat(parts) {
  const n = parts.map((p) => p.toLowerCase());
  return n.every((p) => p === n[0]) || n.some((p, i) => i > 0 && p === n[i - 1]);
}

function judge(name, lines, start) {
  const parts = lines.flatMap((l) => splitByGrammar(l, start));
  if (parts.length < 2) return null;
  const n = parts.map((p) => p.toLowerCase());
  const isSame = n.every((p) => p === n[0]);
  const multiLine = lines.length > 1;
  if (name === 'referrer-policy' && !multiLine) {
    if (!referrerRepeat(parts)) return null;
    return { parts, isSame: true, kind: 'repeated token', multiLine };
  }
  const kind = isSame ? 'set twice with the same value' : 'set twice with different values';
  return { parts, isSame, kind, multiLine };
}

/**
 * @param {unknown} headers — WHATWG Headers-like or plain object
 * @returns {Array<{id:string,severity:string,message:string,suggestion:string}>}
 */
function duplicateHeaderChecks(headers) {
  const findings = [];
  for (const name of Object.keys(SINGLE_VALUE_HEADERS)) {
    const spec = SINGLE_VALUE_HEADERS[name];
    const lines = rawLines(headers, name);
    const v = judge(name, lines, spec.start);
    if (!v) continue;
    const why = v.isSame ? 'two layers both add it' : 'which one applies depends on the client';
    const effect = (v.isSame ? spec.sameEffect : spec.diffEffect)({ parts: v.parts, lines: lines.length });
    const hard = ERROR_ON_ANY_DUPLICATE.has(name) || (ERROR_ON_DIFFERENT.has(name) && !v.isSame);
    findings.push({
      id: 'live-duplicate-header-value',
      severity: hard ? 'error' : 'warning',
      message: `${name} ${v.kind} (\`${v.parts.join(', ')}\`): ${why}. ${effect[0].toUpperCase()}${effect.slice(1)}`,
      suggestion: `Set ${name} in exactly one layer (the app or the proxy) and remove it from the other.`,
    });
  }
  return findings;
}

module.exports = { duplicateHeaderChecks, splitByGrammar, SINGLE_VALUE_HEADERS };
