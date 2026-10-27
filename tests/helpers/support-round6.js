'use strict';

/**
 * Shared by the round 6 tests of PR 7291 (tests/support-money-round6-*.test.js): the chat on the stateless path, one agent-mode turn
 * with a fake store and mail, and the reserve a message's hand-off files under.
 */

const assert = require('node:assert/strict');

const { handleChat, handleStatelessMessage, AGENT_ENABLED_ENV, isShortMessage } = require('../../website/app/lib/support/chat-handler');
const { answerQuestion } = require('../../website/app/lib/support/engine');
const budget = require('../../website/app/lib/support/budget');
const { supportSql } = require('./support-sql');
const { scriptedFetch } = require('./support-deps');
const { RateLimiter, PRESETS } = require('../../lib/rate-limit');

const NOW = new Date('2026-10-27T09:00:00Z');
const SECRET = 'test-session-secret-not-real'; // gluecron:allow-secret

async function stateless(message) {
  return (await handleStatelessMessage({
    body: { message }, env: {}, clientIp: () => '203.0.113.9', limiter: { check: async () => ({ allowed: true }) },
  })).body;
}

function mail() {
  const sent = [];
  const deliver = async (m) => { sent.push(m); return { ok: true, id: `m${sent.length}` }; };
  deliver.sent = sent;
  return deliver;
}

/** One agent-mode turn (a fresh store and client each time) with a contact address; { body, sent }. */
async function agentTurn(message, i = 1) {
  const sql = supportSql(); const deliver = mail();
  const r = await handleChat({
    body: { message, contactEmail: `c${i}@example.com` }, session: null, clientIp: () => `198.51.100.${i % 250}`,
    env: { SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1' }, getSql: () => sql, deliver,
    statelessLimiter: new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() }), fetch: scriptedFetch([]), now: NOW,
  });
  return { body: r.body, sent: deliver.sent };
}

/** The reserve a message's hand-off files under (budget.js ticketCapReason), as the chat handler computes it. */
const capReason = async (m) => {
  const r = await answerQuestion({ message: m, conversationId: 'c', ipKey: 'ip:x', account: null }, { env: {}, isModelEnabled: async () => false });
  assert.equal(r.state, 'handoff', m);
  return budget.ticketCapReason(r.handoff, { short: isShortMessage(m) });
};

const onEnv = () => ({ SESSION_SECRET: SECRET, GATETEST_SALES_PAUSED: '0', [AGENT_ENABLED_ENV]: '1' });
const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });

module.exports = { NOW, SECRET, stateless, mail, agentTurn, capReason, onEnv, limiter, supportSql, scriptedFetch, handleChat };
