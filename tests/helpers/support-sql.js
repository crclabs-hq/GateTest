'use strict';

/**
 * In-memory stand-in for the support store's Postgres statements
 * (website/app/lib/support/store.js, account.js, admin-report.js), over the
 * shared usage_events fake (tests/helpers/medic-deps.js withUsageLedger).
 *
 * Every statement is matched by its normalised text and answered from
 * `sql.state`; an unrecognised statement throws, so a new query cannot pass
 * by being ignored. Every call is logged in `sql.log` with its parameter
 * values — the own-account isolation tests read that log to prove an
 * identifier from the request never reached a query.
 *
 * The conditional writes (caps, holds, ticket claim) apply the SAME
 * condition the SQL states, so a test of "the 6th call is refused" exercises
 * the statement's own rule. That they are atomic in real Postgres is proved
 * against a real server in tests/heavy/support-store-pg.test.js.
 */

const { withUsageLedger } = require('./medic-deps');

function text(strings) {
  return strings.join(' $ ').replace(/\s+/g, ' ').trim().toLowerCase();
}

function supportSql({ scans = [], subscriptions = [] } = {}) {
  const state = {
    conversations: new Map(), messages: [], ipCalls: new Map(), ipCallRows: new Map(), ticketDay: new Map(), rateHits: new Map(),
    spendDay: new Map(), controls: new Map(), scans, subscriptions,
  };
  const log = [];
  let messageId = 0;

  async function inner(strings, ...values) {
    const t = text(strings);
    log.push({ text: t, values });
    if (t.startsWith('create table') || t.startsWith('create index') || t.startsWith('create unique index')) return [];

    // conversations
    if (t.startsWith('insert into support_conversations')) {
      const [id, createdAt, updatedAt, channel, ownerKey, contactEmail, ipKey] = values;
      state.conversations.set(id, { id, created_at: new Date(createdAt), updated_at: new Date(updatedAt), channel, owner_key: ownerKey, contact_email: contactEmail, ip_key: ipKey, model_calls: 0, escalations: 0, last_state: null, handoff_reason: null, ticket_status: 'none', ticket_ref: null, rating: null, rated_at: null });
      return [];
    }
    if (t.startsWith('alter table')) return [];
    if (t.startsWith('select id, channel, owner_key, contact_email, model_calls, ticket_status, rating from support_conversations')) {
      const [id, ownerKey] = values;
      const r = state.conversations.get(id);
      return r && r.owner_key === (ownerKey ?? null) ? [{ ...r }] : [];
    }
    if (t.startsWith('select model_calls, escalations from support_conversations')) {
      const r = state.conversations.get(values[0]);
      return r ? [{ model_calls: r.model_calls, escalations: r.escalations }] : [];
    }
    if (t.startsWith('select model_calls from support_conversations')) {
      const r = state.conversations.get(values[0]);
      return r ? [{ model_calls: r.model_calls }] : [];
    }
    if (t.startsWith('select ticket_status from support_conversations')) {
      const r = state.conversations.get(values[0]);
      return r ? [{ ticket_status: r.ticket_status }] : [];
    }
    if (t.startsWith('update support_conversations set model_calls = model_calls + 1')) {
      const [esc, id, cap, escCap] = values;
      const r = state.conversations.get(id);
      if (!r || !(r.model_calls < cap) || !(r.escalations < escCap)) return [];
      r.model_calls += 1;
      r.escalations += esc;
      return [{ model_calls: r.model_calls }];
    }
    if (t.startsWith('update support_conversations set model_calls = model_calls - 1')) {
      const [esc, id] = values;
      const r = state.conversations.get(id);
      if (r && r.model_calls > 0) { r.model_calls -= 1; r.escalations -= esc; }
      return [];
    }
    if (t.startsWith('update support_conversations set last_state')) {
      const [st, reason, updatedAt, id] = values;
      const r = state.conversations.get(id);
      if (r) Object.assign(r, { last_state: st, handoff_reason: reason ?? r.handoff_reason, updated_at: new Date(updatedAt) });
      return [];
    }
    if (t.startsWith('update support_conversations set contact_email')) {
      const [email, id] = values;
      const r = state.conversations.get(id);
      if (r) r.contact_email = email;
      return [];
    }
    if (t.startsWith("update support_conversations set ticket_status = 'filing'")) {
      const [at, id] = values;
      const r = state.conversations.get(id);
      if (!r || !['none', 'failed'].includes(r.ticket_status)) return [];
      Object.assign(r, { ticket_status: 'filing', ticket_at: new Date(at) });
      return [{ id }];
    }
    if (t.startsWith('update support_conversations set ticket_status = $')) {
      const [status, ref, id] = values;
      const r = state.conversations.get(id);
      if (r && r.ticket_status === 'filing') Object.assign(r, { ticket_status: status, ticket_ref: ref });
      return [];
    }
    if (t.startsWith('update support_conversations set rating')) {
      const [rating, at, id, ownerKey] = values;
      const r = state.conversations.get(id);
      if (!r || r.owner_key !== (ownerKey ?? null)) return [];
      Object.assign(r, { rating, rated_at: new Date(at) });
      return [{ id }];
    }

    // messages
    if (t.startsWith('insert into support_messages')) {
      const [conversationId, createdAt, role, content, st, modelState, citations] = values;
      messageId += 1;
      state.messages.push({ id: messageId, conversation_id: conversationId, created_at: new Date(createdAt), role, content, state: st, model_state: modelState, citations });
      return [];
    }
    if (t.startsWith('select role, content from ( select id, role, content from support_messages')) {
      const [conversationId, limit] = values;
      return state.messages.filter((m) => m.conversation_id === conversationId).slice(-limit).map((m) => ({ role: m.role, content: m.content }));
    }
    if (t.startsWith("select count(*)::int as count from support_messages where conversation_id = $ and role = 'user'")) {
      const [conversationId] = values;
      return [{ count: state.messages.filter((m) => m.conversation_id === conversationId && m.role === 'user').length }];
    }

    // durable counters
    if (t.startsWith('insert into support_rate_hits')) {
      const [ipKey, windowStart, max] = values;
      const k = `${ipKey}|${windowStart}`;
      const n = state.rateHits.get(k) || 0;
      if (n >= 1 && !(n < max)) return [];
      state.rateHits.set(k, n + 1);
      return [{ hits: n + 1 }];
    }
    if (t.startsWith('delete from support_rate_hits') || t.startsWith('delete from support_ip_calls')) return [];
    if (t.startsWith('delete from support_messages where conversation_id in')) {
      const cutoff = new Date(values[0]);
      const old = new Set([...state.conversations.values()].filter((r) => r.updated_at < cutoff).map((r) => r.id));
      state.messages = state.messages.filter((m) => !old.has(m.conversation_id));
      return [];
    }
    if (t.startsWith('delete from support_conversations where updated_at <')) {
      const cutoff = new Date(values[0]);
      const gone = [...state.conversations.values()].filter((r) => r.updated_at < cutoff).map((r) => ({ id: r.id }));
      for (const g of gone) state.conversations.delete(g.id);
      return gone;
    }
    if (t.startsWith('select calls, escalations from support_ip_calls')) {
      const r = state.ipCallRows.get(`${values[0]}|${values[1]}`);
      return r ? [{ ...r }] : [];
    }
    if (t.startsWith('select calls from support_ip_calls')) {
      const r = state.ipCallRows.get(`${values[0]}|${values[1]}`);
      return r ? [{ calls: r.calls }] : [];
    }
    if (t.startsWith('insert into support_ip_calls')) {
      const [ipKey, day, esc, esc2, cap, escCap] = values;
      const k = `${ipKey}|${day}`;
      const r = state.ipCallRows.get(k);
      if (!r) { state.ipCallRows.set(k, { calls: 1, escalations: esc }); state.ipCalls.set(k, 1); return [{ calls: 1 }]; }
      if (!(r.calls < cap) || !(r.escalations < escCap)) return [];
      r.calls += 1; r.escalations += esc2;
      state.ipCalls.set(k, r.calls);
      return [{ calls: r.calls }];
    }
    if (t.startsWith('update support_ip_calls set calls = calls - 1')) {
      const [esc, ipKey, day] = values;
      const k = `${ipKey}|${day}`;
      const r = state.ipCallRows.get(k);
      if (r && r.calls > 0) { r.calls -= 1; r.escalations -= esc; state.ipCalls.set(k, r.calls); }
      return [];
    }
    if (t.startsWith('with sub_ip as ( insert into support_ticket_day')) {
      const [subIp, day, subIp2, subPerIp, subPerIp2, subGlobal, , subGlobalCap, subGlobalCap2, ipKey, , perIp, subIp3, perIp2, , global, global2] = values;
      if (subIp !== null) {
        const si = state.ticketDay.get(`${subIp}|${day}`) || 0;
        if (!(subPerIp > 0) || !(si < subPerIp2)) return [{ ip_n: null, global_n: null }];
        state.ticketDay.set(`${subIp}|${day}`, si + 1);
        const sg = state.ticketDay.get(`${subGlobal}|${day}`) || 0;
        if (!(subGlobalCap > 0) || !(sg < subGlobalCap2)) return [{ ip_n: null, global_n: null }];
        state.ticketDay.set(`${subGlobal}|${day}`, sg + 1);
      }
      void subIp2; void subIp3;
      const ip = state.ticketDay.get(`${ipKey}|${day}`) || 0;
      if (!(perIp > 0) || !(ip < perIp2)) return [{ ip_n: null, global_n: null }];
      state.ticketDay.set(`${ipKey}|${day}`, ip + 1);
      const g = state.ticketDay.get(`global|${day}`) || 0;
      if (!(global > 0) || !(g < global2)) return [{ ip_n: ip + 1, global_n: null }];
      state.ticketDay.set(`global|${day}`, g + 1);
      return [{ ip_n: ip + 1, global_n: g + 1 }];
    }
    if (t.startsWith('insert into support_spend_day')) {
      const [day, worst, spent, worst2, cap, spent2, cap2] = values;
      const row = state.spendDay.get(day);
      if (!(spent + worst2 <= cap)) return [];
      if (!row) { state.spendDay.set(day, { held_micros: worst, booked_micros: 0 }); return [{ held_micros: worst }]; }
      if (!(Math.max(spent2, row.booked_micros) + row.held_micros + worst <= cap2)) return [];
      row.held_micros += worst;
      return [{ held_micros: row.held_micros }];
    }
    if (t.startsWith('update support_spend_day')) {
      const [worst, actual, day] = values;
      const row = state.spendDay.get(day);
      if (row) { row.held_micros = Math.max(0, row.held_micros - worst); row.booked_micros += actual; }
      return [];
    }
    if (t.startsWith('select held_micros, booked_micros from support_spend_day')) {
      const row = state.spendDay.get(values[0]);
      return row ? [{ ...row }] : [];
    }

    // controls
    if (t.startsWith('select value from support_controls')) {
      const r = state.controls.get(values[0]);
      return r ? [{ value: r.value }] : [];
    }
    if (t.startsWith('select value, updated_at, updated_by from support_controls')) {
      const r = state.controls.get(values[0]);
      return r ? [{ ...r }] : [];
    }
    if (t.startsWith('insert into support_controls')) {
      const [key, value, at, by] = values;
      state.controls.set(key, { value, updated_at: new Date(at), updated_by: by });
      return [];
    }

    // own account (account.js) — the filter honours the parameter it is given
    if (t.startsWith('select tier, status, score, repo_url, created_at, results from scans where lower(customer_email) = $')) {
      const [email, limit] = values;
      return state.scans.filter((s) => s.customer_email.toLowerCase() === email).sort((a, b) => b.created_at - a.created_at).slice(0, limit);
    }
    if (t.startsWith('select count(*)::int as n from scans where lower(customer_email) = $')) {
      return [{ n: state.scans.filter((s) => s.customer_email.toLowerCase() === values[0]).length }];
    }
    if (t.startsWith('select repo_url, status, current_period_end from continuous_subscriptions where lower(customer_email) = $')) {
      return state.subscriptions.filter((s) => s.customer_email.toLowerCase() === values[0]);
    }

    // admin report (admin-report.js)
    if (t.startsWith("select coalesce(last_state, 'none') as state, channel, count(*)::int as n from support_conversations")) {
      const from = new Date(values[0]);
      const groups = new Map();
      for (const r of state.conversations.values()) {
        if (r.created_at < from) continue;
        const k = `${r.last_state || 'none'}|${r.channel}`;
        groups.set(k, (groups.get(k) || 0) + 1);
      }
      return [...groups].map(([k, n]) => ({ state: k.split('|')[0], channel: k.split('|')[1], n }));
    }
    if (t.startsWith('select count(*)::int as n from support_messages')) {
      return [{ n: state.messages.filter((m) => m.created_at >= new Date(values[0])).length }];
    }
    if (t.startsWith('select count(*)::int as n from support_conversations where created_at >=')) {
      return [{ n: [...state.conversations.values()].filter((r) => r.created_at >= new Date(values[0])).length }];
    }
    if (t.startsWith('select rating, count(*)::int as n from support_conversations')) {
      const from = new Date(values[0]);
      const up = [...state.conversations.values()].filter((r) => r.rated_at && r.rated_at >= from && r.rating === 'up').length;
      const down = [...state.conversations.values()].filter((r) => r.rated_at && r.rated_at >= from && r.rating === 'down').length;
      return [...(up ? [{ rating: 'up', n: up }] : []), ...(down ? [{ rating: 'down', n: down }] : [])];
    }
    if (t.startsWith('select handoff_reason as reason, ticket_status, count(*)::int as n from support_conversations')) {
      const from = new Date(values[0]);
      const groups = new Map();
      for (const r of state.conversations.values()) {
        if (r.created_at < from || !r.handoff_reason) continue;
        const k = `${r.handoff_reason}|${r.ticket_status}`;
        groups.set(k, (groups.get(k) || 0) + 1);
      }
      return [...groups].map(([k, n]) => ({ reason: k.split('|')[0], ticket_status: k.split('|')[1], n }));
    }
    if (t.startsWith('select c.id, c.created_at, c.channel, c.handoff_reason, c.ticket_status')) {
      return [...state.conversations.values()]
        .filter((r) => r.handoff_reason)
        .sort((a, b) => b.created_at - a.created_at)
        .slice(0, values[0])
        .map((r) => ({
          id: r.id, created_at: r.created_at, channel: r.channel, handoff_reason: r.handoff_reason, ticket_status: r.ticket_status,
          signed_in: r.owner_key !== null,
          first_message: (state.messages.find((m) => m.conversation_id === r.id && m.role === 'user') || {}).content || null,
        }));
    }
    throw new Error(`support sql fake: unrecognised statement: ${t.slice(0, 100)}`);
  }
  inner.state = state;
  const sql = withUsageLedger(inner);
  sql.log = log;
  return sql;
}

module.exports = { supportSql };
