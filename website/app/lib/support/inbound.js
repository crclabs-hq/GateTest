'use strict';
/**
 * Inbound support mail (GT-F.12). One POST per mail, authenticated, behind a
 * flag that is OFF unless exactly "1". The mail becomes a conversation on the
 * 'email' channel, handed off to a person with reason 'inbound_mail': the
 * Ops app Support tab and /admin/support list it. The fact-sheet agent is NOT
 * run on it (no metered path exists for mail yet) and nothing is sent back:
 * an auto-reply to the public is Boss Rule 9 (follow-up, needs Craig).
 *
 * Contract: POST JSON { from, subject, text } with either
 *   Authorization: Bearer <secret>  or  X-Signal-Signature: sha256=<hmac(secret, rawBody)>
 * Responses: 404 flag off (no DB), 503 secret missing, 401 bad auth,
 * 413/400 too big or malformed, 429 rate limited, 201 { handled:false, ticket },
 * 200 { duplicate:true, ticket } for a replay, 503 { handled:false, reason }.
 * Body cap: readBodyCapped refuses a declared or streamed body over 64 KB
 * before it is buffered.
 * Replay: events-push has no signed timestamp, so none is invented; instead the
 * ticket carries ticket_ref = 'mail:' + sha256(from, subject, text) under a
 * unique partial index, and an identical mail returns the existing ticket.
 * Rate limit (after auth): per sender and global, fail CLOSED (db-rate-limit).
 * The body is never logged. No state is held between requests.
 */

const crypto = require('node:crypto');
const { verifyBearer, verifySignalSignature } = require('../events-push');
const { dbLimiter } = require('../db-rate-limit');
const store = require('./store');

// off-by-default: 2026-11-19 same switch as inboundEnabled() (class d); docs/ops/FEATURE-SWITCHES.md
const INBOUND_ENABLED_ENV = 'GATETEST_SUPPORT_INBOUND_ENABLED';
const INBOUND_SECRET_ENV = 'GATETEST_SUPPORT_INBOUND_SECRET';
const MAX_RAW_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 4000;
const MAX_SUBJECT_CHARS = 200;
const SENDER_WINDOW = { windowMs: 60_000, maxRequests: 5 };
const GLOBAL_WINDOW = { windowMs: 60_000, maxRequests: 60 };
const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,255}\.[^\s@<>]{2,}$/;

// off-by-default: 2026-11-19 inbound mail needs the support agent privacy gate and a signed secret, both Craig's (class d); docs/ops/FEATURE-SWITCHES.md
const inboundEnabled = (env) => Boolean(env) && env[INBOUND_ENABLED_ENV] === '1';
const reply = (status, body) => ({ status, body });
const sha = (x) => crypto.createHash('sha256').update(x).digest('hex');

let _limiters = null;
/** The two fail-closed limiters, built once per process (configuration, not request state). */
function defaultLimiters() {
  if (!_limiters) {
    _limiters = {
      sender: dbLimiter({ namespace: 'support-inbound-sender', preset: SENDER_WINDOW, failMode: 'closed' }).limiter,
      global: dbLimiter({ namespace: 'support-inbound-global', preset: GLOBAL_WINDOW, failMode: 'closed' }).limiter,
    };
  }
  return _limiters;
}

/**
 * Read a request body but stop at `max` bytes. A Content-Length over the cap is
 * refused before any byte is read; with none, the stream is read with a
 * running count and cancelled at the cap.
 * @returns {Promise<{ text: string } | { tooLarge: true } | { error: true }>}
 */
async function readBodyCapped(req, max = MAX_RAW_BYTES) {
  const declared = req.headers.get('content-length');
  if (declared !== null && declared !== '' && !(Number(declared) <= max)) return { tooLarge: true };
  if (!req.body) return { text: '' };
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > max) { await reader.cancel().catch(() => {}); return { tooLarge: true }; }
      chunks.push(Buffer.from(value));
    }
  } catch { return { error: true }; }
  return { text: Buffer.concat(chunks).toString('utf8') };
}

/** "Name <a@b.example>" or "a@b.example" -> the bare address, else null. */
function addressOf(from) {
  if (typeof from !== 'string' || from.length > 320) return null;
  const m = from.match(/<([^<>]+)>\s*$/);
  const addr = (m ? m[1] : from).trim();
  return EMAIL_RE.test(addr) ? addr.toLowerCase() : null;
}

function validate(rawBody) {
  let o;
  try { o = JSON.parse(rawBody); } catch { return { error: 'body is not JSON' }; }
  if (!o || typeof o !== 'object' || Array.isArray(o)) return { error: 'body must be an object' };
  const from = addressOf(o.from);
  if (!from) return { error: 'from is not an e-mail address' };
  if (typeof o.text !== 'string' || !o.text.trim()) return { error: 'text is required' };
  if (o.text.length > MAX_TEXT_CHARS) return { error: `text is over ${MAX_TEXT_CHARS} characters` };
  if (o.subject != null && typeof o.subject !== 'string') return { error: 'subject must be a string' };
  const subject = String(o.subject || '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, MAX_SUBJECT_CHARS);
  return { from, subject, text: o.text };
}

/** null when allowed; else the refusal. A limiter store failure is 503 not handled, never open. */
async function rateLimited(l, from) {
  try {
    const results = [await l.sender.check(sha(from).slice(0, 32)), await l.global.check('all')];
    for (const r of results) {
      if (r.failedClosed) return reply(503, { handled: false, reason: 'rate limiter unavailable; the mail was NOT recorded' });
      if (!r.allowed) return reply(429, { handled: false, reason: 'rate limited; the mail was NOT recorded', retryAfterMs: r.resetMs });
    }
    return null;
  } catch {
    return reply(503, { handled: false, reason: 'rate limiter unavailable; the mail was NOT recorded' });
  }
}

/** File the ticket once per distinct mail. Returns the reply; throws on a store error. */
async function fileTicket(sql, mail, now) {
  await store.ensureSupportSchema(sql); // the unique idx_support_inbound_ref index is baseline-owned (ADR-003)
  const ref = `mail:${sha(`${mail.from}\n${mail.subject}\n${mail.text}`)}`;
  const id = store.newConversationId();
  const at = now.toISOString();
  const made = await sql`INSERT INTO support_conversations (id, created_at, updated_at, channel, contact_email, ticket_ref, last_state, handoff_reason)
    VALUES (${id}, ${at}, ${at}, 'email', ${mail.from}, ${ref}, 'handoff', 'inbound_mail')
    ON CONFLICT (ticket_ref) WHERE ticket_ref LIKE 'mail:%' DO NOTHING RETURNING id`;
  if (!made.length) {
    const prior = await sql`SELECT id FROM support_conversations WHERE ticket_ref = ${ref}`;
    return reply(200, { handled: false, duplicate: true, ticket: prior[0] ? prior[0].id : null });
  }
  const content = mail.subject ? `Subject: ${mail.subject}\n\n${mail.text}` : mail.text;
  try {
    await store.appendMessage(sql, { conversationId: id, role: 'user', content, now });
  } catch (err) {
    // A ticket row without its message must not turn a retry into a "duplicate": remove it.
    try { await sql`DELETE FROM support_conversations WHERE id = ${id} AND channel = 'email'`; } catch { /* the 503 says not handled */ }
    throw err;
  }
  return reply(201, { handled: false, ticket: id, note: 'ticket created for a person; the agent did not handle it' });
}

/**
 * @param {{ rawBody: string, authorization?: string|null, signature?: string|null, env: object, getSql: () => Function, limiters?: object|null, now?: Date }} r
 * @returns {Promise<{ status: number, body: object }>}
 */
async function handleInbound({ rawBody, authorization = null, signature = null, env, getSql, limiters = null, now = new Date() }) {
  if (!inboundEnabled(env)) return reply(404, { error: 'not found' });
  const secret = env[INBOUND_SECRET_ENV];
  if (!secret) return reply(503, { error: 'not configured', handled: false });
  if (!verifyBearer(authorization, secret) && !verifySignalSignature(rawBody, signature, secret)) {
    return reply(401, { error: 'unauthorized' });
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_RAW_BYTES) return reply(413, { error: 'mail too large' });
  const mail = validate(rawBody);
  if (mail.error) return reply(400, { error: mail.error });
  const limited = await rateLimited(limiters || defaultLimiters(), mail.from);
  if (limited) return limited;
  try {
    return await fileTicket(getSql(), mail, now);
  } catch (err) {
    // Visible, and never the mail: the error class only.
    return reply(503, { handled: false, reason: 'ticket store unavailable; the mail was NOT recorded', error: err && err.name ? err.name : 'Error' });
  }
}

module.exports = { handleInbound, readBodyCapped, inboundEnabled, addressOf, INBOUND_ENABLED_ENV, INBOUND_SECRET_ENV, MAX_RAW_BYTES, MAX_TEXT_CHARS };
