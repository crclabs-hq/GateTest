'use strict';
/**
 * One support chat turn, end to end, as a plain function the route calls —
 * so every security property is tested on the code that runs, without a
 * Next.js harness.
 *
 *   1. shape-check the body: `message` (or the old widget's `messages[]`,
 *      whose LAST user turn is the message — its other turns, and above all
 *      its assistant turns, are ignored: history comes from the store only);
 *      optional `conversationId`; optional `contactEmail` for a visitor who
 *      is not signed in (a reply address, never an account to read)
 *   2. derive the client key: HMAC(SESSION_SECRET, client IP) — no raw IP
 *      is stored; the IP itself comes from the INJECTED clientIp(), the
 *      deployment's one helper (the route passes lib/rate-limit
 *      extractClientIp), so a fix to that helper reaches every limit here
 *   3. the durable message rate limit (store.takeMessageSlot), replacing
 *      the per-process limiter /api/chat had
 *   4. find the conversation the requester may continue, else start one
 *   5. the signed-in customer's own account facts — from the SESSION e-mail
 *      only (account.js); no field of the body is ever passed to it
 *   6. the engine, with the store's counters and control
 *   7. a hand-off files one support@ ticket (claimed atomically) when there
 *      is an address to reply to, and the text says what really happened
 *   8. both turns stored, the user's redacted (credentials, e-mail
 *      addresses — feedback-redact.js)
 *
 * Returns `{ status, body }`; never throws for a customer-caused problem.
 */

const crypto = require('node:crypto');
const store = require('./store');
const { ownAccountFacts } = require('./account');
const { answerQuestion } = require('./engine');
const { compose } = require('./copy');
const { sendTicket } = require('./ticket');
const { redactFeedbackText } = require('../feedback-redact');
const { MAX_MESSAGE_CHARS } = require('./intent');
const { PRESETS: RATE_PRESETS } = require('../../../../lib/rate-limit');

const CONTACT_EMAIL_RE = /^[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)+$/;

/** The chat's message rate — PRESETS.chat in lib/rate-limit.js, the one definition. */
function messagesPerMinute() {
  return RATE_PRESETS.chat.maxRequests;
}

/** HMAC of the client IP under SESSION_SECRET; null when there is no secret. */
function ipKeyFor(ip, secret) {
  if (!secret) return null;
  return `ip:${crypto.createHmac('sha256', secret).update(`support:${String(ip || 'unknown')}`).digest('base64url').slice(0, 32)}`;
}

/** The message a body carries, or null. */
function messageOf(body) {
  if (!body || typeof body !== 'object') return null;
  if (typeof body.message === 'string') return body.message;
  if (Array.isArray(body.messages)) {
    for (let i = body.messages.length - 1; i >= 0; i -= 1) {
      const m = body.messages[i];
      if (m && m.role === 'user' && typeof m.content === 'string') return m.content;
    }
  }
  return null;
}

function contactOf(body) {
  const raw = body && typeof body.contactEmail === 'string' ? body.contactEmail.trim() : '';
  return raw && raw.length <= 200 && CONTACT_EMAIL_RE.test(raw) ? raw.toLowerCase() : null;
}

/**
 * @param {{
 *   body: unknown,
 *   session: { email: string } | null,     // from the verified cookie, or null
 *   clientIp: () => string,               // the deployment's one client-IP helper, injected
 *   env: object,
 *   sql: Function,
 *   deliver: Function,                    // lib/mail-transport.js deliver
 *   fetch?: Function, now?: Date,
 * }} req
 * @returns {Promise<{ status: number, body: object }>}
 */
async function handleSupportMessage({ body, session, clientIp, env, sql, deliver, fetch: fetchImpl, now = new Date() }) {
  const message = messageOf(body);
  if (message === null) return { status: 400, body: { error: 'message is required' } };
  if (message.length > MAX_MESSAGE_CHARS * 2) return { status: 413, body: { error: 'message too long' } };

  // The client IP comes from the caller's helper, never from a header read
  // here: whatever fixes that helper (e.g. which forwarding-proxy hop to
  // trust) fixes every support limit with it.
  if (typeof clientIp !== 'function') throw new Error('support chat: a clientIp() function is required');
  const ipKey = ipKeyFor(clientIp(), env.SESSION_SECRET);
  if (!ipKey) return { status: 503, body: { error: 'Support chat is not configured on this deployment.' } };
  if (!sql) return { status: 503, body: { error: 'Support chat is not configured on this deployment.' } };

  await store.ensureSupportSchema(sql);
  if (!(await store.takeMessageSlot(sql, { ipKey, max: messagesPerMinute(), now }))) {
    return { status: 429, body: { error: 'rate_limited', text: "You're sending messages faster than I can take them. Wait a minute and try again." } };
  }

  const sessionEmail = session && typeof session.email === 'string' && session.email.includes('@') ? session.email.trim().toLowerCase() : null;
  const ownerKey = store.ownerKeyFor(sessionEmail);
  const requested = body && typeof body.conversationId === 'string' ? body.conversationId : null;
  let conversation = requested ? await store.conversationFor(sql, { id: requested, ownerKey }) : null;
  const contact = sessionEmail || contactOf(body);
  if (!conversation) {
    const id = await store.createConversation(sql, { channel: 'web', ownerKey, contactEmail: contact, ipKey, now });
    conversation = { id, contact_email: contact, ticket_status: 'none' };
  } else if (!conversation.contact_email && contact) {
    await store.setContactEmail(sql, { conversationId: conversation.id, email: contact });
    conversation.contact_email = contact;
  }

  const history = await store.historyOf(sql, conversation.id);
  const account = sessionEmail ? await ownAccountFacts(sql, sessionEmail) : null;

  const result = await answerQuestion(
    { message, history, conversationId: conversation.id, ipKey, account },
    {
      env, sql, now, fetch: fetchImpl,
      apiKey: env.ANTHROPIC_API_KEY,
      isModelEnabled: () => store.isModelEnabled(sql),
      counters: store.supportCounters(sql),
    },
  );

  // Never store a pasted credential, even redacted-looking: the turn is
  // replaced by a marker. Everything else is stored redacted.
  const storedUser = result.intent === 'credential'
    ? '[message withheld: it contained a credential]'
    : (redactFeedbackText(message) || '[empty]');
  await store.appendMessage(sql, { conversationId: conversation.id, role: 'user', content: storedUser, now });

  let ticket = 'none';
  if (result.handoff) {
    if (conversation.contact_email) {
      if (await store.claimTicket(sql, { conversationId: conversation.id, now })) {
        const transcript = [...await store.historyOf(sql, conversation.id), { role: 'assistant', content: result.text }];
        const sent = await sendTicket({
          conversationId: conversation.id, channel: 'web', reason: result.handoff.reason,
          contactEmail: conversation.contact_email, signedIn: Boolean(sessionEmail), transcript,
        }, { deliver });
        await store.finishTicket(sql, { conversationId: conversation.id, filed: sent.filed, ref: sent.ref || null });
        ticket = sent.filed ? 'filed' : 'failed';
      } else {
        // Already filed, or another request is filing it right now. Only a
        // ticket that is recorded as filed is reported as filed; one still
        // in flight is not claimed as a success — the customer gets the
        // address instead.
        ticket = (await store.ticketStatus(sql, conversation.id)) === 'filed' ? 'filed' : 'none';
      }
    }
  }

  const text = compose(result, { ticket });
  await store.appendMessage(sql, { conversationId: conversation.id, role: 'assistant', content: text, state: result.state, modelState: result.modelState, citations: result.citations, now });
  await store.recordOutcome(sql, { conversationId: conversation.id, state: result.state, handoffReason: result.handoff ? result.handoff.reason : null, now });

  return {
    status: 200,
    body: {
      conversationId: conversation.id,
      text,
      state: result.state,
      modelState: result.modelState,
      citations: result.citations,
      handoff: result.handoff ? { reason: result.handoff.reason, ticket } : null,
      needsContact: Boolean(result.handoff) && !conversation.contact_email,
    },
  };
}

module.exports = { handleSupportMessage, ipKeyFor, messageOf };
