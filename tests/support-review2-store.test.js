// =============================================================================
// SUPPORT STORE — round 2 of the adversarial review (comment cc874605,
// APPROVE with non-blocking notes), as tests
// =============================================================================
// Red on 856c6f47:
//   1. the privacy flag is ON only for exactly "1" — the comment said so,
//      the code trimmed (" 1 " and "1\n" turned the agent on);
//   2. the flag-off path had no per-IP message limit at all. It now has
//      one — in-process, because the gate forbids any chat write — at the
//      agent's own rate (PRESETS.chat), and still issues no SQL.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { handleChat, supportAgentEnabled, AGENT_ENABLED_ENV } = require('../website/app/lib/support/chat-handler');
const { RateLimiter, PRESETS } = require('../lib/rate-limit');
const { supportSql } = require('./helpers/support-sql');
const { scriptedFetch } = require('./helpers/support-deps');

const NOW = new Date('2026-10-25T09:00:00Z');
const OFF = { SESSION_SECRET: 'test-session-secret-not-real', GATETEST_SALES_PAUSED: '0' }; // gluecron:allow-secret

describe('1. the flag is exactly "1"', () => {
  for (const v of [' 1 ', '1\n', ' 1', '1 ', '01', '1.0', '\t1']) {
    it(`${JSON.stringify(v)} is OFF`, () => assert.equal(supportAgentEnabled({ [AGENT_ENABLED_ENV]: v }), false));
  }
  it('control: "1" is on', () => assert.equal(supportAgentEnabled({ [AGENT_ENABLED_ENV]: '1' }), true));
});

describe('2. the flag-off path is rate limited per IP, and still writes nothing', () => {
  const limiter = () => new RateLimiter({ ...PRESETS.chat, now: () => NOW.getTime() });
  const turn = (sql, statelessLimiter, ip) => handleChat({
    body: { message: 'How much is a Quick Scan?' }, session: null, clientIp: () => ip, env: OFF,
    getSql: () => sql, deliver: async () => { throw new Error('no mail'); }, statelessLimiter, fetch: scriptedFetch([]), now: NOW,
  });

  it(`the ${PRESETS.chat.maxRequests + 1}th message in a minute from one IP is refused; another IP is not; no SQL at all`, async () => {
    const sql = supportSql();
    const l = limiter();
    const statuses = [];
    for (let i = 0; i <= PRESETS.chat.maxRequests; i += 1) statuses.push((await turn(sql, l, '198.51.100.7')).status);
    assert.deepEqual(statuses, [...Array(PRESETS.chat.maxRequests).fill(200), 429]);
    assert.equal((await turn(sql, l, '198.51.100.8')).status, 200);
    assert.equal(sql.log.length, 0);
  });

  it('the refusal says so in the same words as the agent\'s durable limit', async () => {
    const l = limiter();
    let r;
    for (let i = 0; i <= PRESETS.chat.maxRequests; i += 1) r = await turn(supportSql(), l, '198.51.100.9');
    assert.equal(r.body.error, 'rate_limited');
    assert.match(r.body.text, /faster than I can take them/);
  });

  it('without a limiter the flag-off path refuses to run (a wiring bug, not an open door)', async () => {
    await assert.rejects(turn(supportSql(), undefined, '198.51.100.1'), /needs a rate limiter/);
  });

  it('the route gives the handler an in-process limiter at the chat rate', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'api', 'chat', 'route.ts'), 'utf8');
    assert.match(src, /const statelessLimiter = new RateLimiter\(PRESETS\.chat\);/);
    assert.match(src, /\n\s+statelessLimiter,\n/);
  });
});
