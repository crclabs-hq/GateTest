'use strict';

/**
 * live-duplicate-header-value (issue 21430): a single-value response header
 * that arrives as two or more values. fetch() joins repeated header lines
 * with ", ", and Node's http hands a plain-object caller an array, so both
 * shapes are read here. A doubled header always means two layers (app and
 * proxy, say) both think they own it.
 *
 * Deliberately NOT in the table: Content-Security-Policy (several policies
 * are legal), Vary, Cache-Control, Accept-*, Link, Set-Cookie and
 * Permissions-Policy (all list-valued).
 */

// header -> what a client does with the duplicate (used in the message).
const SINGLE_VALUE_HEADERS = {
  'x-content-type-options': 'current browsers accept a repeat of nosniff, but a differing value is ignored and the header is an ownership conflict',
  'x-frame-options': 'a value list is not valid, so browsers may ignore the header and leave the page frameable',
  'strict-transport-security': 'only the first policy counts, so the second layer\'s policy is silently dropped',
  'referrer-policy': 'a comma list is read as a fallback list and the last recognised token wins, so a repeat adds nothing',
  'access-control-allow-origin': 'browsers reject a multi-value Access-Control-Allow-Origin outright and the cross-origin request fails',
  'access-control-allow-credentials': 'only the exact value "true" is valid, so a doubled value is rejected',
  'cross-origin-opener-policy': 'a value list is invalid and the policy is ignored',
  'cross-origin-embedder-policy': 'a value list is invalid and the policy is ignored',
  'cross-origin-resource-policy': 'a value list is invalid and the policy is ignored',
  'x-xss-protection': 'a value list is invalid and clients differ on which part they honour',
  'content-type': 'clients differ on which media type they use',
  'x-dns-prefetch-control': 'a value list is invalid and clients differ on which part they honour',
};

const ERROR_ON_ANY_DUPLICATE = new Set(['access-control-allow-origin']);
const ERROR_ON_DIFFERENT = new Set(['x-frame-options']);

/** Split on commas that are not inside a double-quoted string. */
function splitOutsideQuotes(value) {
  const parts = [];
  let cur = '';
  let quoted = false;
  for (let i = 0; i < value.length; i += 1) {
    const ch = value[i];
    if (ch === '\\' && quoted) { cur += ch + (value[i + 1] || ''); i += 1; continue; }
    if (ch === '"') quoted = !quoted;
    if (ch === ',' && !quoted) { parts.push(cur); cur = ''; continue; }
    cur += ch;
  }
  parts.push(cur);
  return parts.map((p) => p.trim()).filter(Boolean);
}

/** The value(s) of one header as trimmed parts, plus whether it came as
 *  separate lines (an array). Returns null when absent or empty. */
function headerParts(raw) {
  if (raw === null || raw === undefined) return null;
  if (Array.isArray(raw)) {
    const lines = raw.map((v) => String(v).trim()).filter(Boolean);
    return lines.length ? { parts: lines, lines: true } : null;
  }
  const parts = splitOutsideQuotes(String(raw));
  return parts.length ? { parts, lines: false } : null;
}

function describe(name, parts, lines) {
  const norm = parts.map((p) => p.toLowerCase());
  const same = norm.every((p) => p === norm[0]);
  if (name === 'referrer-policy' && !lines) {
    // A comma list is a legitimate fallback list; only an exact repeated
    // token is a defect.
    if (new Set(norm).size === norm.length) return null;
    return { same: true, kind: 'repeated token' };
  }
  return { same, kind: same ? 'set twice with the same value' : 'set twice with different values' };
}

/**
 * @param {(name:string)=>unknown} get — reads a header by lowercase name
 * @returns {Array<{id:string,severity:string,message:string,suggestion:string}>}
 */
function duplicateHeaderChecks(get) {
  const findings = [];
  for (const name of Object.keys(SINGLE_VALUE_HEADERS)) {
    const got = headerParts(get(name));
    if (!got || got.parts.length < 2) continue;
    const verdict = describe(name, got.parts, got.lines);
    if (!verdict) continue;
    const shown = got.parts.join(', ');
    const why = verdict.same
      ? 'two layers both add it'
      : 'which one applies depends on the client';
    const hard = ERROR_ON_ANY_DUPLICATE.has(name) || (ERROR_ON_DIFFERENT.has(name) && !verdict.same);
    findings.push({
      id: 'live-duplicate-header-value',
      severity: hard ? 'error' : 'warning',
      message: `${name} ${verdict.kind} (\`${shown}\`): ${why}. ${SINGLE_VALUE_HEADERS[name]}`,
      suggestion: `Set ${name} in exactly one layer (the app or the proxy) and remove it from the other.`,
    });
  }
  return findings;
}

module.exports = { duplicateHeaderChecks, splitOutsideQuotes, SINGLE_VALUE_HEADERS };
