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
 *      deployment's one helper (the route passes lib/client-ip
 *      clientKey), so a fix to that helper reaches every limit here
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
const { MAX_MESSAGE_CHARS, wordCount } = require('./intent');
const { PRESETS: RATE_PRESETS } = require('../../../../lib/rate-limit');
const { supportTicketCaps } = require('./budget');

/**
 * The privacy gate (adversarial review of #6989): until Craig has the
 * privacy text and a retention window, the agent stores NOTHING. Unless
 * this is exactly "1", a turn is answered statelessly from the fact sheet —
 * no database, no ticket, no model — and the rating route answers 404.
 */
const AGENT_ENABLED_ENV = 'GATETEST_SUPPORT_AGENT_ENABLED';
function supportAgentEnabled(env) {
  // Exactly "1": no trimming, so " 1 ", "1\n" and "01" are all OFF — what
  // the comment above says, and the safe reading of a mistyped value.
  return Boolean(env) && env[AGENT_ENABLED_ENV] === '1';
}

/** Hand-offs that file a ticket by themselves: the customer asked for a person, for something only a person can do, or wrote in a script only a person can read. */
const TICKET_REASONS = Object.freeze(['requested', 'money_action', 'unsupported_language', 'not_understood']);

/**
 * A message in a script the agent cannot read files a ticket only when it
 * has at least this many words (intent.wordCount): "Привет" alone is a
 * greeting, and the reply still gives the support address (review a8c5a4b8).
 */
const MIN_WORDS_FOR_UNSUPPORTED_TICKET = 3;

/**
 * A message the agent did not positively understand (default-deny.js) files a
 * ticket when it has at least this many words.
 */
const MIN_WORDS_FOR_NOT_UNDERSTOOD_TICKET = 2;

/**
 * Round 3 of PR 7291: a message of ONE word ("paise", "cashback", "payback",
 * "paisa") or of a symbol ("£") may be a money request in a word the agent does
 * not read, and the two-word minimum left it with the address only and no
 * ticket. The rule is turned round, in the direction of default-deny: a short
 * message files a ticket UNLESS it is a greeting or an acknowledgement - the
 * closed list below, every entry of which says nothing and asks nothing - or
 * has no letter, number or symbol in it at all ("?", "..."). The reply still
 * gives the address either way; the tickets a flood of one-word messages could
 * open are bounded by the not_understood sub-cap and sit outside the money
 * reserve (budget.js).
 */
const ACKNOWLEDGEMENTS = Object.freeze(new Set([
  'hi', 'hii', 'hiya', 'hello', 'hellooo', 'hey', 'heya', 'yo', 'sup', 'hola', 'bonjour', 'salut', 'hallo', 'ciao', 'ola', 'namaste', 'aloha',
  'thanks', 'thank', 'thx', 'ty', 'cheers', 'merci', 'gracias', 'danke', 'obrigado', 'grazie',
  'ok', 'okay', 'k', 'kk', 'yes', 'yep', 'yeah', 'no', 'nope', 'bye', 'goodbye', 'test', 'testing', 'ping',
  '你好', '您好', 'こんにちは', '안녕', '안녕하세요',
]));

/** Is this message empty of content, or only a greeting or an acknowledgement? */
function saysNothing(message) {
  const text = String(message || '').normalize('NFKC');
  if (!/[\p{L}\p{N}\p{S}]/u.test(text)) return true;
  const words = text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  return ACKNOWLEDGEMENTS.has(words);
}

/** Does this hand-off file a ticket by itself? */
function filesTicket(handoff, message) {
  if (!handoff || !TICKET_REASONS.includes(handoff.reason)) return false;
  if (handoff.reason === 'unsupported_language') return wordCount(message) >= MIN_WORDS_FOR_UNSUPPORTED_TICKET;
  if (handoff.reason === 'not_understood') return wordCount(message) >= MIN_WORDS_FOR_NOT_UNDERSTOOD_TICKET || !saysNothing(message);
  return true;
}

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
    return { status: 429, body: RATE_LIMITED };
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

  // A signed-in ticket always replies to the session e-mail (never an
  // address a body or an earlier anonymous visitor supplied).
  const replyTo = sessionEmail || conversation.contact_email;
  let ticket = 'none';
  if (filesTicket(result.handoff, message)) {
    if (replyTo) {
      if (await store.claimTicket(sql, { conversationId: conversation.id, now })) {
        const caps = supportTicketCaps(env, result.handoff.reason);
        if (!(await store.takeTicketSlot(sql, { ipKey, now, perIp: caps.perIp, global: caps.global, sub: caps.sub }))) {
          // Over a daily ticket cap: nothing is sent, the reply gives the address.
          await store.finishTicket(sql, { conversationId: conversation.id, filed: false });
        } else {
          const transcript = [...await store.historyOf(sql, conversation.id), { role: 'assistant', content: result.text }];
          const sent = await sendTicket({
            conversationId: conversation.id, channel: 'web', reason: result.handoff.reason,
            contactEmail: replyTo, signedIn: Boolean(sessionEmail), transcript,
          }, { deliver });
          await store.finishTicket(sql, { conversationId: conversation.id, filed: sent.filed, ref: sent.ref || null });
          ticket = sent.filed ? 'filed' : 'failed';
        }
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
      // A hand-off that files nothing by itself OFFERS a person; the
      // customer's explicit request then files (once, under the caps).
      offerPerson: Boolean(result.handoff) && !TICKET_REASONS.includes(result.handoff.reason) && ticket !== 'filed',
      needsContact: Boolean(result.handoff) && !replyTo,
      mode: 'agent',
    },
  };
}

/** The flag-off limiter's key: a hash of the client IP, held only in that process's memory. */
function statelessKeyFor(ip) {
  return `ip:${crypto.createHash('sha256').update(`support-stateless:${String(ip || 'unknown')}`).digest('base64url').slice(0, 32)}`;
}

const RATE_LIMITED = { error: 'rate_limited', text: "You're sending messages faster than I can take them. Wait a minute and try again." };

/**
 * The flag-off answer: the engine with no store, no key, no control and no
 * counters — it can only triage and retrieve. Nothing is written anywhere:
 * the per-IP message limit (PRESETS.chat, the same rate as the agent's
 * durable one) is the caller's in-process limiter, because the privacy gate
 * forbids a support_* write. It is per instance, which bounds a flood of
 * retrieval-only answers — the path costs no model call and files nothing.
 *
 * @param {{ body: unknown, env: object, clientIp: () => string,
 *   limiter: { check: (key: string) => Promise<{ allowed: boolean }> }, now?: Date }} req
 */
async function handleStatelessMessage({ body, env, clientIp, limiter, now = new Date() }) {
  if (typeof clientIp !== 'function') throw new Error('support chat: a clientIp() function is required');
  if (!limiter || typeof limiter.check !== 'function') throw new Error('support chat: the flag-off path needs a rate limiter');
  const message = messageOf(body);
  if (message === null) return { status: 400, body: { error: 'message is required' } };
  if (message.length > MAX_MESSAGE_CHARS * 2) return { status: 413, body: { error: 'message too long' } };
  if (!(await limiter.check(statelessKeyFor(clientIp()))).allowed) return { status: 429, body: RATE_LIMITED };
  const result = await answerQuestion(
    { message, history: [], conversationId: null, ipKey: null, account: null },
    { env, now, isModelEnabled: async () => false },
  );
  return {
    status: 200,
    body: {
      conversationId: null,
      text: compose(result, { ticket: 'none' }),
      state: result.state,
      modelState: result.modelState || (result.state === 'facts_only' ? 'off' : null),
      citations: result.citations,
      handoff: result.handoff ? { reason: result.handoff.reason, ticket: 'none' } : null,
      offerPerson: false,
      needsContact: false,
      mode: 'stateless',
    },
  };
}

/**
 * What /api/chat runs: the privacy gate, then the stateless answer or the
 * full agent. `getSql` is called only when the agent is enabled, so a
 * flag-off deployment never opens the database for chat; `statelessLimiter`
 * (the route's in-process lib/rate-limit RateLimiter) only when it is off.
 */
async function handleChat({ body, session, clientIp, env, getSql, deliver, statelessLimiter, fetch: fetchImpl, now = new Date() }) {
  if (!supportAgentEnabled(env)) return handleStatelessMessage({ body, env, clientIp, limiter: statelessLimiter, now });
  return handleSupportMessage({ body, session, clientIp, env, sql: getSql(), deliver, fetch: fetchImpl, now });
}

module.exports = { handleChat, handleSupportMessage, handleStatelessMessage, supportAgentEnabled, AGENT_ENABLED_ENV, TICKET_REASONS, MIN_WORDS_FOR_UNSUPPORTED_TICKET, MIN_WORDS_FOR_NOT_UNDERSTOOD_TICKET, filesTicket, ipKeyFor, statelessKeyFor, messageOf };
