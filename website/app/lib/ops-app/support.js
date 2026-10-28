'use strict';

/**
 * GateTest Ops app: support tickets and CSAT, read from the support agent's
 * own tables (lib/support/store.js: support_conversations, support_messages).
 *
 * What the agent persists, and so what this can say:
 *   - a TICKET is a conversation whose hand-off filed an e-mail to support@
 *     (ticket_status filing | filed | failed). There is no ticket table and no
 *     "resolved" state: a filed ticket is answered by e-mail, outside the store.
 *   - CSAT is the up/down rating on a conversation (rating, rated_at).
 *
 * Three states, never zeros that look like "no tickets" (Doctrine #1):
 *   - agent OFF (GATETEST_SUPPORT_AGENT_ENABLED not exactly "1", the chat
 *     handler's own gate, imported not re-typed): nothing is stored, so no SQL
 *     is issued at all, and the answer says exactly that;
 *   - agent ON and readable: tickets and stats;
 *   - agent ON and unreadable: notChecked with the reason.
 *
 * The read is strictly SELECT: no schema creation and no pruning, unlike
 * support/admin-report.js, which writes. The tab body is the signed-in admin's
 * own view (device token, no-store). Lock-screen and push text never come from
 * here: alerts.js builds a fixed body and publicAlert drops everything else.
 */

const { reasonOf } = require('./util');
const { redactCardData } = require('../feedback-redact');
const { supportAgentEnabled, AGENT_ENABLED_ENV } = require('../support/chat-handler');

const DISABLED = [`support agent disabled (${AGENT_ENABLED_ENV} off)`];
const TICKET_LIMIT = 100;
const WINDOW_DAYS = 30;
const DAY_MS = 86400000;
const SUMMARY_CHARS = 200;

/** The tab's word for a store ticket_status. Filed means "e-mailed to support@, awaiting a person". */
const STATUS_OF = Object.freeze({ filed: 'open', failed: 'failed', filing: 'filing' });

const isoOf = (v) => (v instanceof Date ? v.toISOString() : String(v));
const count = (rows, key, val) => Number((rows.find((r) => r[key] === val) || {}).n) || 0;

async function readTickets(sql) {
  const rows = await sql`SELECT c.id, c.ticket_status, COALESCE(c.ticket_at, c.created_at) AS at, c.contact_email,
      (SELECT m.content FROM support_messages m WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.id ASC LIMIT 1) AS first_message
    FROM support_conversations c
    WHERE c.ticket_status IN ('filing', 'filed', 'failed')
    ORDER BY COALESCE(c.ticket_at, c.created_at) DESC LIMIT ${TICKET_LIMIT}::int`;
  return rows.map((r) => ({
    id: r.id,
    email: r.contact_email || null,
    // Redacted on read too: a turn stored before cards were redacted must not reach the Ops app.
    summary: typeof r.first_message === 'string' ? redactCardData(r.first_message).slice(0, SUMMARY_CHARS) : null,
    status: STATUS_OF[r.ticket_status] || 'unknown',
    createdAt: isoOf(r.at),
  }));
}

async function readStats(sql, now) {
  const from = new Date(now.getTime() - WINDOW_DAYS * DAY_MS).toISOString();
  const tickets = await sql`SELECT ticket_status, COUNT(*)::int AS n FROM support_conversations
    WHERE ticket_status IN ('filed', 'failed') AND COALESCE(ticket_at, created_at) >= ${from} GROUP BY 1`;
  const ratings = await sql`SELECT rating, COUNT(*)::int AS n FROM support_conversations
    WHERE rating IS NOT NULL AND rated_at >= ${from} GROUP BY 1`;
  return {
    windowDays: WINDOW_DAYS,
    csatUp: count(ratings, 'rating', 'up'),
    csatDown: count(ratings, 'rating', 'down'),
    openTickets: count(tickets, 'ticket_status', 'filed'),
    failedTickets: count(tickets, 'ticket_status', 'failed'),
  };
}

/** @param {{ sql: Function, env: object, now?: Date }} deps */
async function buildSupport({ sql, env, now = new Date() }) {
  if (!supportAgentEnabled(env)) return { tickets: [], stats: null, notChecked: DISABLED };
  try {
    const tickets = await readTickets(sql);
    const stats = await readStats(sql, now);
    return { tickets, stats };
  } catch (err) {
    return { tickets: [], stats: null, notChecked: [`support-store: ${reasonOf(err)}`] };
  }
}

module.exports = { buildSupport, DISABLED };
