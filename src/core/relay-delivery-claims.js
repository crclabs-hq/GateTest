'use strict';
/**
 * A relay's ACCEPT recorded as a DELIVERY — ONE definition (Doctrine §4),
 * used by the dataIntegrity module.
 *
 * An SMTP relay answering 2xx to DATA (or `sendMail` resolving) means the
 * relay took responsibility for the message. It does not mean the recipient's
 * server did. A worker that writes `status: 'delivered'` on that success path
 * tells the customer something it never saw (AlecRae services/mta/src/worker.ts
 * recorded `delivered` per recipient the moment the relay returned success).
 * The honest words are accepted / sent / queued / relayed; "delivered" belongs
 * to a DSN, webhook or delivery-receipt handler.
 *
 * Fires: a delivered-like status WRITE (object field, assignment, SQL SET,
 * markDelivered(), a delivered event) whose enclosing block also contains an
 * earlier relay/send call, with nothing closing in between — i.e. the claim is
 * on that call's success path.
 * Quiet: accepted/sent/queued/relayed; a claim inside a handler whose own
 * header names a receipt (dsn, webhook, delivery report, bounce, callback);
 * a delivered value only READ (where/find/filter/comparison).
 * Not checked: a file that sends through a relay and also writes delivered,
 * but not on the same success path (the link runs through another function).
 */
const { maskSource } = require('./source-strip');

const RELAY_RECV_RE = /relay|smtp|transport|mailer|mta|mx\b|ses\b|postmark|sendgrid|mailgun/i;
const SEND_RE = /((?:[A-Za-z_$][\w$]*\s*(?:\?\.|\.)\s*)*)([A-Za-z_$][\w$]*)\s*\(/g;
const SEND_METHODS = new Set(['send', 'sendraw', 'sendmessage', 'submit', 'deliver', 'sendemail', 'sendbatch']);

const DELIVERED_WORD = '(?:delivered|DELIVERED|Delivered)';
const FIELD_RE = new RegExp('\\b(?:status|state|deliveryStatus|delivery_status|deliverystate)\\s*[:=](?![=])\\s*(?:[\'"`]' + DELIVERED_WORD + '[\'"`]|[A-Za-z_$][\\w$]*\\s*\\.\\s*' + DELIVERED_WORD + '\\b)', 'g');
const MARK_RE = /\bmark(?:As)?Delivered\s*\(/g;
const EVENT_RE = /\b(?:emit|publish|dispatch|track|record\w*Event|log\w*Event)\s*\(\s*[^)]*['"`](?:[\w.-]*[.:_-])?delivered['"`]/gi;
const SQL_RE = /\bUPDATE\b[\s\S]{0,300}?\bSET\b[\s\S]{0,300}?\bstatus\s*=\s*'delivered'/gi;

const READ_CTX_RE = /(?:where|find\w*|filter|select|count|eq|ne|and|or|inArray|having|some|every|query)$/;
const RECEIPT_HEADER_RE = /dsn|webhook|receipt|delivery[-_ ]?(?:report|status|notification|event|callback)|bounce|notification|postback|callback|mdn|\bon(?:Delivery|Bounce)/i;

// A send VERB naming a relay or SMTP hop, minus the names that only configure
// or describe one (`relayModeFromEnv`, `relayEnabled`, `smtpConfig`).
const SEND_VERB_RE = /^(?:send\w*|relay(?:to\w*|send\w*|message|mail|email)?|submit\w*|deliverVia\w*)$/i;
const NOT_A_SEND_RE = /mode|env|config|option|status|plan|enabled|result|name|provider|policy|limit|check|health|select|resolve|parse|build|create/i;

function isSendCall(recv, method) {
  if (NOT_A_SEND_RE.test(method) || !SEND_VERB_RE.test(method)) return false;
  const m = method.toLowerCase();
  if (m === 'sendmail') return true;
  if (/relay|smtp/.test(m)) return true;
  return SEND_METHODS.has(m) && RELAY_RECV_RE.test(recv);
}

function depthMap(masked) {
  const depth = new Int32Array(masked.length + 1);
  let d = 0;
  for (let i = 0; i < masked.length; i += 1) {
    if (masked[i] === '{') d += 1;
    else if (masked[i] === '}') d -= 1;
    depth[i + 1] = d;
  }
  return depth;
}

function sendCalls(masked) {
  const calls = [];
  const re = new RegExp(SEND_RE.source, 'g');
  let m;
  while ((m = re.exec(masked)) !== null) {
    if (/^(?:function|if|for|while|switch|catch|return|await)$/.test(m[2])) continue;
    if (isSendCall(m[1], m[2])) calls.push(m.index + m[1].length);
  }
  return calls;
}

/** Is index c inside the parens of a READ (where/find/filter/…)? */
function inReadContext(masked, c) {
  let depth = 0;
  for (let i = c - 1; i >= 0 && i > c - 600; i -= 1) {
    const ch = masked[i];
    if (ch === ')') depth += 1;
    else if (ch === '(') {
      if (depth === 0) {
        const head = /([A-Za-z_$][\w$]*)\s*$/.exec(masked.slice(Math.max(0, i - 40), i));
        if (head && READ_CTX_RE.test(head[1])) return true;
      } else depth -= 1;
    } else if (ch === ';') return false;
  }
  return false;
}

/** Text of the header (up to 200 chars) of each block enclosing c, innermost first. */
function enclosingHeaders(masked, text, depth, c) {
  const heads = [];
  let want = depth[c];
  for (let i = c - 1; i >= 0 && want > 0; i -= 1) {
    if (masked[i] === '{' && depth[i] === want - 1) {
      // raw: route paths are strings; cut at the previous statement so a
      // neighbouring handler's name is not read as this block's header
      heads.push(text.slice(Math.max(0, i - 200), i).split(/[;}]/).pop());
      want -= 1;
    }
  }
  return heads;
}

/** An earlier send call whose own block is still open at claim c, i.e. c is
 *  on that call's success path (nearest such call wins). */
function linkedSend(masked, depth, sends, c) {
  let best = -1;
  for (const s of sends) {
    if (s >= c || c - s > 30000) continue;
    let min = depth[s];
    for (let i = s; i <= c; i += 1) if (depth[i] < min) min = depth[i];
    if (min >= depth[s] && s > best) best = s;
  }
  return best;
}

function claimsIn(masked, text) {
  const out = [];
  // The word "delivered" lives inside a string, so each shape is matched on the
  // RAW text and kept only where its first character is code (the mask kept
  // it). The SQL shape is the opposite: it lives wholly inside a string.
  for (const re of [FIELD_RE, MARK_RE, EVENT_RE, SQL_RE]) {
    const r = new RegExp(re.source, re.flags);
    const sql = re === SQL_RE;
    let m;
    while ((m = r.exec(text)) !== null) {
      const isCode = masked[m.index] === text[m.index];
      if (isCode !== sql) out.push({ index: m.index, kind: sql ? 'sql' : 'code' });
    }
  }
  return out;
}

function lineOf(text, idx) { return text.slice(0, idx).split(/\r?\n/).length; }

/**
 * @returns {{claims: Array<{line:number, sendLine:number}>, notChecked: boolean}}
 */
function findRelayAcceptAsDelivered(text, rel) {
  const masked = maskSource(text, rel || 'x.ts');
  const sends = sendCalls(masked);
  const all = sends.length ? claimsIn(masked, text) : [];
  if (all.length === 0) return { claims: [], notChecked: false };
  const depth = depthMap(masked);
  const claims = [];
  let unlinked = 0;
  for (const c of all) {
    if (c.kind === 'code' && inReadContext(masked, c.index)) continue;
    if (enclosingHeaders(masked, text, depth, c.index).slice(0, 3).some((h) => RECEIPT_HEADER_RE.test(h))) continue;
    const s = linkedSend(masked, depth, sends, c.index);
    if (s < 0) { unlinked += 1; continue; }
    claims.push({ line: lineOf(text, c.index), sendLine: lineOf(text, s) });
  }
  return { claims, notChecked: claims.length === 0 && unlinked > 0 };
}

module.exports = { findRelayAcceptAsDelivered };
