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
 * 413/400 too big or malformed, 201 { handled:false, ticket }, 503 { handled:false, reason }.
 * The body is never logged. No state is held between requests.
 */

const { verifyBearer, verifySignalSignature } = require('../events-push');
const store = require('./store');

const INBOUND_ENABLED_ENV = 'GATETEST_SUPPORT_INBOUND_ENABLED';
const INBOUND_SECRET_ENV = 'GATETEST_SUPPORT_INBOUND_SECRET';
const MAX_RAW_BYTES = 64 * 1024;
const MAX_TEXT_CHARS = 4000;
const MAX_SUBJECT_CHARS = 200;
const EMAIL_RE = /^[^\s@<>]{1,64}@[^\s@<>]{1,255}\.[^\s@<>]{2,}$/;

const inboundEnabled = (env) => Boolean(env) && env[INBOUND_ENABLED_ENV] === '1';
const reply = (status, body) => ({ status, body });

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

/**
 * @param {{ rawBody: string, authorization?: string|null, signature?: string|null, env: object, getSql: () => Function, now?: Date }} r
 * @returns {Promise<{ status: number, body: object }>}
 */
async function handleInbound({ rawBody, authorization = null, signature = null, env, getSql, now = new Date() }) {
  if (!inboundEnabled(env)) return reply(404, { error: 'not found' });
  const secret = env[INBOUND_SECRET_ENV];
  if (!secret) return reply(503, { error: 'not configured', handled: false });
  if (!verifyBearer(authorization, secret) && !verifySignalSignature(rawBody, signature, secret)) {
    return reply(401, { error: 'unauthorized' });
  }
  if (Buffer.byteLength(rawBody, 'utf8') > MAX_RAW_BYTES) return reply(413, { error: 'mail too large' });
  const mail = validate(rawBody);
  if (mail.error) return reply(400, { error: mail.error });
  try {
    const sql = getSql();
    await store.ensureSupportSchema(sql);
    const id = await store.createConversation(sql, { channel: 'email', contactEmail: mail.from, now });
    const content = mail.subject ? `Subject: ${mail.subject}\n\n${mail.text}` : mail.text;
    await store.appendMessage(sql, { conversationId: id, role: 'user', content, now });
    await store.recordOutcome(sql, { conversationId: id, state: 'handoff', handoffReason: 'inbound_mail', now });
    return reply(201, { handled: false, ticket: id, note: 'ticket created for a person; the agent did not handle it' });
  } catch (err) {
    // Visible, and never the mail: the error class only.
    return reply(503, { handled: false, reason: 'ticket store unavailable; the mail was NOT recorded', error: err && err.name ? err.name : 'Error' });
  }
}

module.exports = { handleInbound, inboundEnabled, addressOf, INBOUND_ENABLED_ENV, INBOUND_SECRET_ENV, MAX_RAW_BYTES, MAX_TEXT_CHARS };
