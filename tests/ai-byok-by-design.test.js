'use strict';
// A server AI key that is deliberately absent (GATETEST_AI_MODE=byok) reads not-checked, never down,
// so the estate probe stops going red on it. Control pair: no flag + no key, and a configured key that
// errors, both still fail. Never inferred from "the key is missing".
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { judgeAi, aiModeByok, AI_BYOK_REASON } = require('../website/app/lib/health-composite');
const { computePlatformHealth } = require('../website/app/lib/platform-health');
const { _mappers: { mapAi } } = require('../website/app/lib/public-status');

const ok = { status: 'ok' };
const verdict = (ai) => ({ checks: { db: ok, queue: ok, ai, mail: ok, runtime: ok } });
const health = (ai) => computePlatformHealth({ verdict: verdict(ai), backups: { status: 'ok' } });

describe('GATETEST_AI_MODE is the one explicit signal', () => {
  it('only exactly byok (any case, trimmed) counts', () => {
    assert.equal(aiModeByok({ GATETEST_AI_MODE: 'byok' }), true);
    assert.equal(aiModeByok({ GATETEST_AI_MODE: ' BYOK ' }), true);
    for (const v of [undefined, '', '1', 'off', 'true', 'byok-ish']) assert.equal(aiModeByok({ GATETEST_AI_MODE: v }), false);
    assert.equal(aiModeByok(null), false);
  });
});

describe('judgeAi', () => {
  it('no key + byok flag: not-checked with the fixed reason', () => {
    assert.deepEqual(judgeAi({ keyConfigured: false, byok: true, provider: 'cannot-tell' }), { status: 'not-checked', reason: AI_BYOK_REASON });
  });
  it('CONTROL: no key, no flag: still down', () => {
    assert.equal(judgeAi({ keyConfigured: false, byok: false, provider: 'cannot-tell' }).status, 'down');
    assert.equal(judgeAi({ keyConfigured: false, provider: 'cannot-tell' }).status, 'down');
  });
  it('CONTROL: key configured and rejected, flag set: still down', () => {
    assert.equal(judgeAi({ keyConfigured: true, byok: true, provider: 'dead' }).status, 'down');
  });
});

describe('platform health (what the estate probe reads)', () => {
  it('byok-off AI: healthy, with the ai_byok note and no reason', () => {
    assert.deepEqual(health({ status: 'not-checked', reason: AI_BYOK_REASON }), { healthy: true, healthReasons: [], healthNotes: ['ai_byok'] });
  });
  it('CONTROL: missing key without the flag (down): unhealthy deep_ai_not_ok', () => {
    const r = health({ status: 'down', reason: 'AI provider key not configured' });
    assert.equal(r.healthy, false);
    assert.deepEqual(r.healthReasons, ['deep_ai_not_ok']);
  });
  it('CONTROL: configured but erroring (down): unhealthy', () => {
    assert.equal(health({ status: 'down', reason: 'AI provider rejected the key' }).healthy, false);
  });
  it('CONTROL: a different not-checked reason is the ordinary unverified note, not byok', () => {
    assert.deepEqual(health({ status: 'not-checked', reason: 'key configured; the provider could not be asked' }).healthNotes, ['ai_unverified']);
  });
});

describe('public status', () => {
  it('ai_byok reads paused; a failing reading still reads degraded', () => {
    assert.equal(mapAi({ healthReasons: [], healthNotes: ['ai_byok'] }).state, 'paused');
    assert.equal(mapAi({ healthReasons: ['deep_ai_not_ok'], healthNotes: [] }).state, 'degraded');
  });
});

describe('the production web unit declares the build-out AI mode (audit A6, 2026-11-30)', () => {
  const unit = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'infra', 'systemd', 'gatetest-web.service'), 'utf8');
  it('sets GATETEST_AI_MODE=byok, which the health judgement reads as declared-off', () => {
    const m = unit.match(/^Environment=GATETEST_AI_MODE=(.*)$/m);
    assert.ok(m, 'the unit must declare GATETEST_AI_MODE');
    assert.equal(aiModeByok({ GATETEST_AI_MODE: m[1] }), true);
    assert.deepEqual(judgeAi({ keyConfigured: false, byok: true, provider: 'cannot-tell' }), { status: 'not-checked', reason: AI_BYOK_REASON });
  });
  it('CONTROL: the declared mode never hides a present, failing key', () => {
    assert.equal(judgeAi({ keyConfigured: true, byok: true, provider: 'dead' }).status, 'down');
    assert.deepEqual(health({ status: 'down' }).healthReasons, ['deep_ai_not_ok']);
  });
});
