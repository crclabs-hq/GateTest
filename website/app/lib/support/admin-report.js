'use strict';
/**
 * What /admin/support shows (Craig's brief: "every model call metered and
 * shown on /admin/support" — cost, volume, satisfaction, escalations).
 *
 * Cost comes from the ONE ledger (usage_events, the rows budget.js books
 * under `support:answer` / `support:escalate`) through usage-ledger's own
 * summarizeUsage — no second cost query. Volume, satisfaction and
 * escalations come from the support store's tables. The configuration block
 * says what the gate will do right now, by the gate's own parsers: the cap
 * (or "not configured — no model calls"), the call caps, the control.
 *
 * Three-state where it matters (Doctrine #1): a section whose query failed
 * reports `not_checked` with the reason, never zeros.
 */

const { summarizeUsage, startOfUtcDay } = require('../usage-ledger');
const { SERVER_ACCOUNT_KEY } = require('../server-spend-guard');
const budget = require('./budget');
const store = require('./store');
const { resolveSupportAgentPolicy } = require('./policy');
const { redactCardData } = require('../feedback-redact');

const RECENT_ESCALATIONS = 25;
const WINDOWS = Object.freeze([['today', 0], ['d7', 7], ['d30', 30]]);

function windowStart(now, days) {
  return days === 0 ? startOfUtcDay(now) : new Date(now.getTime() - days * 86400_000);
}

async function section(fn) {
  try {
    return { state: 'ok', ...(await fn()) };
  } catch (err) {
    return { state: 'not_checked', reason: err instanceof Error ? err.message : String(err) };
  }
}

async function costSection(sql, now) {
  const out = {};
  for (const [name, days] of WINDOWS) {
    const from = windowStart(now, days);
    const routes = {};
    for (const route of [budget.ROUTE_ANSWER, budget.ROUTE_ESCALATE]) {
      const s = await summarizeUsage(sql, SERVER_ACCOUNT_KEY, { from, to: now, suitePrefix: route });
      routes[route] = { calls: s.totals.aiCalls, tokensIn: s.totals.tokensIn, tokensOut: s.totals.tokensOut, usd: s.totals.usdEstimated };
    }
    out[name] = {
      routes,
      calls: Object.values(routes).reduce((n, r) => n + r.calls, 0),
      usd: Number(Object.values(routes).reduce((n, r) => n + r.usd, 0).toFixed(6)),
    };
  }
  return out;
}

async function volumeSection(sql, now) {
  const from = windowStart(now, 30).toISOString();
  const byState = await sql`SELECT COALESCE(last_state, 'none') AS state, channel, COUNT(*)::int AS n
    FROM support_conversations WHERE created_at >= ${from} GROUP BY 1, 2 ORDER BY 3 DESC`;
  const messages = await sql`SELECT COUNT(*)::int AS n FROM support_messages WHERE created_at >= ${from}`;
  const today = await sql`SELECT COUNT(*)::int AS n FROM support_conversations WHERE created_at >= ${startOfUtcDay(now).toISOString()}`;
  return {
    conversationsToday: today.length ? today[0].n : 0,
    conversations30d: byState.reduce((n, r) => n + r.n, 0),
    messages30d: messages.length ? messages[0].n : 0,
    byState: byState.map((r) => ({ state: r.state, channel: r.channel, n: r.n })),
  };
}

async function satisfactionSection(sql, now) {
  const out = {};
  for (const [name, days] of WINDOWS.slice(1)) {
    const rows = await sql`SELECT rating, COUNT(*)::int AS n FROM support_conversations
      WHERE rated_at >= ${windowStart(now, days).toISOString()} AND rating IS NOT NULL GROUP BY 1`;
    const up = (rows.find((r) => r.rating === 'up') || { n: 0 }).n;
    const down = (rows.find((r) => r.rating === 'down') || { n: 0 }).n;
    out[name] = { up, down, rated: up + down };
  }
  return out;
}

async function escalationSection(sql, now) {
  const from = windowStart(now, 30).toISOString();
  const byReason = await sql`SELECT handoff_reason AS reason, ticket_status, COUNT(*)::int AS n
    FROM support_conversations WHERE created_at >= ${from} AND handoff_reason IS NOT NULL
    GROUP BY 1, 2 ORDER BY 3 DESC`;
  const recent = await sql`SELECT c.id, c.created_at, c.channel, c.handoff_reason, c.ticket_status,
      (c.owner_key IS NOT NULL) AS signed_in,
      (SELECT m.content FROM support_messages m WHERE m.conversation_id = c.id AND m.role = 'user' ORDER BY m.id ASC LIMIT 1) AS first_message
    FROM support_conversations c
    WHERE c.handoff_reason IS NOT NULL
    ORDER BY c.created_at DESC LIMIT ${RECENT_ESCALATIONS}::int`;
  return {
    byReason: byReason.map((r) => ({ reason: r.reason, ticket: r.ticket_status, n: r.n })),
    recent: recent.map((r) => ({
      id: r.id,
      at: r.created_at instanceof Date ? r.created_at.toISOString() : String(r.created_at),
      channel: r.channel,
      reason: r.handoff_reason,
      ticket: r.ticket_status,
      signedIn: Boolean(r.signed_in),
      firstMessage: typeof r.first_message === 'string' ? redactCardData(r.first_message).slice(0, 200) : null,
    })),
  };
}

async function configSection(sql, env, now) {
  const cap = budget.supportDailyCap(env);
  const caps = budget.supportCallCaps(env);
  const policy = resolveSupportAgentPolicy(env);
  const control = await store.modelControlRow(sql);
  const day = await sql`SELECT held_micros, booked_micros FROM support_spend_day WHERE day = ${store.dayOf(now)}`;
  return {
    dailyCapUsd: cap.valid ? cap.micros / 1e6 : null,
    dailyCap: !cap.configured ? budget.REASON_NOT_CONFIGURED : cap.valid ? 'configured' : budget.REASON_MISCONFIGURED,
    callCaps: caps.ok ? { perConversation: caps.perConversation, perIpPerDay: caps.perIpPerDay } : budget.REASON_CAPS_MISCONFIGURED,
    policy,
    control: control ? { value: control.value, updatedAt: control.updated_at, updatedBy: control.updated_by } : { value: 'off (no row — default)' },
    modelOn: Boolean(control && control.value === 'on'),
    apiKeyPresent: Boolean(env.ANTHROPIC_API_KEY),
    heldTodayMicros: day.length ? Number(day[0].held_micros) || 0 : 0,
    bookedTodayMicros: day.length ? Number(day[0].booked_micros) || 0 : 0,
    retention: (() => {
      const r = store.supportRetentionDays(env);
      if (!r.configured) return 'not configured — nothing is deleted';
      return r.valid ? `${r.days} days after the last message (no deletion job is armed yet)` : 'misconfigured — nothing is deleted';
    })(),
    envNames: [budget.SUPPORT_DAILY_AI_BUDGET_ENV, budget.MAX_CALLS_PER_CONVERSATION_ENV, budget.MAX_CALLS_PER_IP_ENV, store.RETENTION_ENV],
  };
}

/**
 * @param {{ sql: Function, env: object, now?: Date }} deps
 */
async function supportReport({ sql, env, now = new Date() }) {
  await store.ensureSupportSchema(sql);
  await store.pruneCounters(sql, { now });
  return {
    generatedAt: now.toISOString(),
    config: await section(() => configSection(sql, env, now)),
    cost: await section(() => costSection(sql, now)),
    volume: await section(() => volumeSection(sql, now)),
    satisfaction: await section(() => satisfactionSection(sql, now)),
    escalations: await section(() => escalationSection(sql, now)),
  };
}

module.exports = { supportReport };
