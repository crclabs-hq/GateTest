'use strict';
/**
 * Evidence that a webhook handler VERIFIES its caller before it uses the payload (webhook-payload module).
 *
 * Reading a signature header, naming it in a comment, or calling an auth helper and ignoring the result proves
 * nothing. Credit is given only for a verification (or gate) whose FAILURE LEAVES the handler before the body
 * fields are used:
 *   - a verifier that throws (`stripe.webhooks.constructEvent`, `webhooks.verify`, `verifyHeader`) that is not
 *     inside a `try` whose catch falls through;
 *   - a boolean verifier / comparison (`verify*Signature`, `isValid*Signature`, `timingSafeEqual`, a digest
 *     compared with `===`/`!==`) inside an `if` whose branch exits (return / throw / next(err) / res.status(4xx));
 *   - an auth call or a compared token in such an `if`, or an auth middleware argument on the route.
 * Every pattern runs on the MASKED handler (strings and comments blanked, offsets kept), so a comment or a string
 * can never count; header NAMES, which live in strings, are read from the raw twin at the same offsets.
 */

const EXIT = String.raw`(?:return\b|throw\b|next\s*\(|res\s*\.\s*(?:status\s*\(\s*[45]\d\d|sendStatus\s*\(\s*[45]\d\d|end\s*\()|reply\s*\.\s*(?:code|status)\s*\(\s*[45]\d\d|ctx\s*\.\s*throw\b|abort\s*\()`;
const EXIT_RE = new RegExp(EXIT);
const THROWING_VERIFIER = String.raw`(?:constructEvent(?:Async)?|verifyHeader|verifyWebhook\w*|webhooks?\s*\.\s*verify|wh\s*\.\s*verify|verifyRequestSignature)`;
const BOOLEAN_VERIFIER = String.raw`(?:verify\w*Signature|validate\w*Signature|isValid\w*Signature|isValidSignature|checkSignature|timingSafeEqual|verifySlack\w*|verifyGithub\w*|verifyShopify\w*)`;
const THROWING_CALL_RE = new RegExp(String.raw`\b${THROWING_VERIFIER}\s*\(`, 'g');
const BOOLEAN_CALL_RE = new RegExp(String.raw`\b${BOOLEAN_VERIFIER}\s*\(`, 'g');
const AUTH_CALL_RE = /\b(?:is(?:Local\w*|Auth\w*)|authenticate\w*|authorize\w*|verify(?:Token|Auth|Jwt|Bearer)\w*|checkAuth\w*|require(?:Auth|Login|Admin)\w*)\s*\(/g;
const AUTH_MIDDLEWARE_RE = /\b(?:require|ensure|verify|authenticate|authorize|auth|protect|guard|login|session|jwt|bearer|apikey|token)\w*/i;
const SIGNATURE_HEADER_NAME_RE = /signature|hmac/i;
const SIG_IDENT = String.raw`\b\w*(?:sig|signature|digest|hmac|mac|expected|provided|token|secret|apikey|key)\w*\b`;

const HEADER_READ_RES = [
  /\b(?:req|request|ctx\s*\.\s*request|c\s*\.\s*req)\s*\.\s*headers\s*\[\s*(['"`])( *)\1\s*\]/gd,
  /\.\s*(?:header|get|getHeader)\s*\(\s*(['"`])( *)\1\s*\)/gd,
];

/** Header names a handler reads in code: [{ name, index }]. */
function headerReads(masked, raw) {
  const out = [];
  for (const re of HEADER_READ_RES) {
    for (const m of masked.matchAll(re)) out.push({ name: raw.slice(m.indices[2][0], m.indices[2][1]).toLowerCase(), index: m.index });
  }
  return out;
}

/** A provider signature header (`stripe-signature`, `x-hub-signature-256`, `x-slack-signature`, any `*-hmac-*`) is read in code. */
function signatureHeaderRead(masked, raw) {
  return headerReads(masked, raw).some((h) => SIGNATURE_HEADER_NAME_RE.test(h.name));
}

/** Index of the matching `)` for the `(` at `open` (masked text), or -1. */
function closeParen(text, open) {
  let depth = 0;
  for (let k = open; k < text.length; k += 1) {
    if (text[k] === '(') depth += 1;
    else if (text[k] === ')' && --depth === 0) return k;
  }
  return -1;
}

/** Does the statement or block starting at `from` exit before its end? */
function exitsAt(text, from) {
  const head = text.slice(from, from + 220);
  const stop = head.search(/;|\n\s*\n|\}\s*(?:else|\n)/);
  return EXIT_RE.test(stop === -1 ? head : head.slice(0, stop + 1)) || /^\s*\{[\s\S]{0,200}?\b(?:return|throw)\b/.test(head);
}

/** The innermost `try {` block containing index `at`: { start, end, catchBody } or null. */
function enclosingTry(masked, at) {
  let found = null;
  for (const m of masked.matchAll(/\btry\s*\{/g)) {
    if (m.index > at) break;
    let depth = 0;
    let end = -1;
    for (let k = m.index + m[0].length - 1; k < masked.length; k += 1) {
      if (masked[k] === '{') depth += 1;
      else if (masked[k] === '}' && --depth === 0) { end = k; break; }
    }
    if (end < at) continue;
    const after = /^\s*catch\s*(?:\([^)]*\))?\s*\{/.exec(masked.slice(end + 1, end + 80));
    let catchBody = null;
    if (after) {
      const open = end + 1 + after[0].length - 1;
      let d = 0;
      for (let k = open; k < masked.length; k += 1) {
        if (masked[k] === '{') d += 1;
        else if (masked[k] === '}' && --d === 0) { catchBody = masked.slice(open + 1, k); break; }
      }
    }
    found = { start: m.index, end, catchBody };
  }
  return found;
}

/** Offset of the first use of body FIELDS (not a destructuring declaration) outside [skipFrom, skipTo]. */
function firstBodyFieldUse(masked, skipFrom, skipTo) {
  const re = /\b(?:req|request)\s*\.\s*body\s*\.\s*[A-Za-z_$]|\bawait\s+(?:req|request|c\s*\.\s*req)\s*\.\s*json\s*\(/g;
  for (const m of masked.matchAll(re)) if (m.index < skipFrom || m.index > skipTo) return m.index;
  return Infinity;
}

function statementBounds(masked, at) {
  const from = Math.max(masked.lastIndexOf('\n', at), masked.lastIndexOf(';', at)) + 1;
  const semi = masked.indexOf(';', at);
  return { from, to: semi === -1 ? masked.length : semi };
}

/** Is the verifier call at `at` a gate: its failure exits (throwing form), or an `if` on its result exits? */
function callGates(masked, at, throwing) {
  const trying = enclosingTry(masked, at);
  if (trying) return Boolean(trying.catchBody && EXIT_RE.test(trying.catchBody)); // an empty catch falls through
  const { from, to } = statementBounds(masked, at);
  const stmt = masked.slice(from, to);
  const ifAt = stmt.search(/\bif\s*\(/);
  if (ifAt !== -1) {
    const open = from + ifAt + stmt.slice(ifAt).indexOf('(');
    const close = closeParen(masked, open);
    return close !== -1 && close > at && exitsAt(masked, close + 1);
  }
  const assigned = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:await\s+)?$/.exec(masked.slice(from, at));
  if (assigned) {
    const name = assigned[1];
    const guard = new RegExp(String.raw`\bif\s*\(\s*!\s*${name}\b[^)]*\)|\bif\s*\(\s*${name}\s*===?\s*false\b[^)]*\)`).exec(masked.slice(to));
    return Boolean(guard) && exitsAt(masked, to + guard.index + guard[0].length);
  }
  return throwing; // a bare `constructEvent(...)` statement throws on failure; a bare boolean verifier is ignored
}

/** `createHmac(...)` whose digest is compared (===, !==, timingSafeEqual) in an `if` that exits. */
function hmacCompareGates(masked) {
  if (!/\bcreateHmac\s*\(/.test(masked)) return -1;
  for (const m of masked.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(masked, open);
    if (close === -1) continue;
    const cond = masked.slice(open, close + 1);
    const compares = /[!=]==?/.test(cond) && new RegExp(SIG_IDENT, 'i').test(cond);
    if ((compares || /\btimingSafeEqual\s*\(/.test(cond)) && exitsAt(masked, close + 1)) return m.index;
  }
  return -1;
}

/** Offset of the earliest verification that dominates the body use, or -1. */
function verificationIndex(masked) {
  const sites = [];
  for (const [re, throwing] of [[THROWING_CALL_RE, true], [BOOLEAN_CALL_RE, false]]) {
    re.lastIndex = 0;
    for (const m of masked.matchAll(re)) if (callGates(masked, m.index, throwing)) sites.push(m.index);
  }
  const h = hmacCompareGates(masked);
  if (h >= 0) sites.push(h);
  return sites.length ? Math.min(...sites) : -1;
}

/** The verified-before-use verdict: true when a gating verification precedes the first body-field use. */
function verifiesBeforeUse(masked) {
  const at = verificationIndex(masked);
  if (at < 0) return false;
  const { from, to } = statementBounds(masked, at);
  return at < firstBodyFieldUse(masked, from, to);
}

/** An auth gate whose failure exits before the body fields are used: an `if` on an auth call or a compared token. */
function authGateBeforeUse(masked, middleware = '') {
  if (middleware && AUTH_MIDDLEWARE_RE.test(middleware)) return true;
  const first = firstBodyFieldUse(masked, -1, -1);
  for (const m of masked.matchAll(/\bif\s*\(/g)) {
    if (m.index > first) break;
    const open = m.index + m[0].length - 1;
    const close = closeParen(masked, open);
    if (close === -1 || !exitsAt(masked, close + 1)) continue;
    const cond = masked.slice(open, close + 1);
    AUTH_CALL_RE.lastIndex = 0;
    if (AUTH_CALL_RE.test(cond)) return true;
    if (/[!=]==?/.test(cond) && new RegExp(SIG_IDENT, 'i').test(cond) && /(?:token|secret|apikey|key|auth|provided|expected)/i.test(cond)) return true;
  }
  // a compared token anywhere before the first field use, exited on later (the destructure may come first)
  for (const m of masked.matchAll(/\bif\s*\(/g)) {
    const open = m.index + m[0].length - 1;
    const close = closeParen(masked, open);
    if (close === -1 || !exitsAt(masked, close + 1)) continue;
    const cond = masked.slice(open, close + 1);
    if (/[!=]==?/.test(cond) && /(?:token|secret|apikey|provided|expected)/i.test(cond)) return true;
  }
  return false;
}

module.exports = { signatureHeaderRead, verifiesBeforeUse, authGateBeforeUse, headerReads };
