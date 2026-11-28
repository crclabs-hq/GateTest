'use strict';
/**
 * Vendor-neutral AI gateway / loopback bridge support across:
 *   - website/app/lib/ai-gateway-url.js (shared SSRF-safe URL builder)
 *   - website/app/lib/secrets/liveness.js (aiGatewayModelsUrl, probeLiveness('AI_BASE_URL'))
 *   - website/app/lib/health-deep.ts (probeAi via AI_BASE_URL when ANTHROPIC_API_KEY is unset)
 *   - website/app/lib/openai-client.ts (resolveChatCompletionsUrl, isOpenAiConfigured, openAiCall)
 *   - website/app/lib/env-catalogue.js (AI_BASE_URL, AI_API_KEY catalogued with bijective console ids)
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { loadTsRoute } = require('./helpers/load-ts-route');

const gatewayUrl = require('../website/app/lib/ai-gateway-url.js');
const liveness = require('../website/app/lib/secrets/liveness.js');
const catalogue = require('../website/app/lib/env-catalogue.js');

const loadOpenAiClient = () => loadTsRoute('app/lib/openai-client.ts', {
  './api-error': { loggedFailure: (_tag, _err, fallback) => fallback },
});

const UNSAFE_URLS = [
  'http://169.254.169.254/latest',
  'https://169.254.169.254/latest',
  'https://metadata.google.internal/v1',
  'https://metadata.google.internal./v1',
  'https://10.77.0.5/v1',
  'https://[::ffff:10.77.0.5]/v1',
  'https://0.0.0.0/v1',
  'https://[::]/v1',
  'http://evil.example.com/v1',
  'http://127.0.0.2:4141/v1',
  'file:///etc/passwd',
  'https://user:pass@gw.example.com/v1',
  'https://user@gw.example.com/v1',
  'https://@gw.example.com/v1',
  'https://:@gw.example.com/v1',
  'https://gw.example.com/v1?',
  'https://gw.example.com/v1#',
  'https://gw.example.com/v1?inject=1',
  'https://gw.example.com/v1#frag',
  'https://gw.exa\nmple.com/v1',
  'not-a-url',
  '',
];

describe('ai-gateway-url & liveness: SSRF-safe URL builder (single shared definition)', () => {
  it('accepts https gateways and loopback http bridges, normalizing paths cleanly', () => {
    assert.equal(liveness.aiGatewayModelsUrl, gatewayUrl.aiGatewayModelsUrl);
    assert.equal(liveness.aiGatewayModelsUrl('http://127.0.0.1:4141/v1'), 'http://127.0.0.1:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('http://127.0.0.1:4141/v1/'), 'http://127.0.0.1:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('http://127.0.0.1:4141//v1'), 'http://127.0.0.1:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('http://127.0.0.1:4141'), 'http://127.0.0.1:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('http://localhost:4141'), 'http://localhost:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('http://[::1]:4141/v1'), 'http://[::1]:4141/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('https://gw.example.com/ai'), 'https://gw.example.com/ai/v1/models');
    assert.equal(liveness.aiGatewayModelsUrl('https://gw.example.com/ai/v1'), 'https://gw.example.com/ai/v1/models');
  });

  it('NEGATIVE CONTROLS: rejects metadata/mesh IPs (even https), empty ?/#/@, control chars, non-loopback http', () => {
    for (const bad of [...UNSAFE_URLS, null, undefined]) {
      assert.equal(liveness.aiGatewayModelsUrl(bad), null, `must reject: ${JSON.stringify(bad)}`);
    }
  });
});

describe('secrets/liveness: probeLiveness("AI_BASE_URL") control pairs', () => {
  const res = (status) => ({ status, text: async () => '{}' });

  it('loopback bridge returning 200 with no AI_API_KEY → alive, GET /v1/models, no Authorization, redirect error', async () => {
    let seen = null;
    const state = await liveness.probeLiveness('AI_BASE_URL', {
      get: (n) => (n === 'AI_BASE_URL' ? 'http://127.0.0.1:4141/v1' : undefined),
      fetch: async (url, init) => { seen = { url, headers: init.headers, method: init.method, redirect: init.redirect }; return res(200); },
    });
    assert.equal(state, 'alive');
    assert.equal(seen.url, 'http://127.0.0.1:4141/v1/models');
    assert.ok(seen.method === undefined || seen.method === 'GET');
    assert.equal(seen.redirect, 'error');
    assert.equal('Authorization' in seen.headers, false);
    assert.equal(seen.headers.Accept, 'application/json');
  });

  it('gateway with AI_API_KEY sends Authorization Bearer; 401/403 → dead, 200 → alive', async () => {
    const auths = [];
    const env = { AI_BASE_URL: 'https://gw.example.com/ai', AI_API_KEY: 'gw-bearer-fixture' };
    const dead401 = await liveness.probeLiveness('AI_BASE_URL', {
      get: (n) => env[n],
      fetch: async (u, init) => { assert.equal(u, 'https://gw.example.com/ai/v1/models'); auths.push(init.headers.Authorization); return res(401); },
    });
    const ok200 = await liveness.probeLiveness('AI_BASE_URL', {
      get: (n) => env[n],
      fetch: async (_u, init) => { auths.push(init.headers.Authorization); return res(200); },
    });
    assert.deepEqual([dead401, ok200], ['dead', 'alive']);
    assert.deepEqual(auths, ['Bearer gw-bearer-fixture', 'Bearer gw-bearer-fixture']);
  });

  it('unsafe URL → dead WITHOUT calling fetch; missing/500/network error → cannot-tell', async () => {
    for (const bad of ['http://evil.example.com/v1', 'https://10.77.0.5/v1', 'https://169.254.169.254/latest']) {
      assert.equal(
        await liveness.probeLiveness('AI_BASE_URL', { get: (n) => (n === 'AI_BASE_URL' ? bad : undefined), fetch: async () => assert.fail('no fetch') }),
        'dead',
      );
    }
    assert.equal(await liveness.probeLiveness('AI_BASE_URL', { get: () => undefined, fetch: async () => assert.fail('no fetch') }), 'cannot-tell');
    const get = (n) => (n === 'AI_BASE_URL' ? 'http://127.0.0.1:4141/v1' : undefined);
    assert.equal(await liveness.probeLiveness('AI_BASE_URL', { get, fetch: async () => res(500) }), 'cannot-tell');
    assert.equal(await liveness.probeLiveness('AI_BASE_URL', { get, fetch: async () => { throw new Error('ECONNREFUSED'); } }), 'cannot-tell');
  });
});

describe('health-deep: probeAi uses AI_BASE_URL gateway when ANTHROPIC_API_KEY is unset', () => {
  async function runRequiredChecksWithEnv(envPatch, fetchImpl) {
    const keys = ['ANTHROPIC_API_KEY', 'AI_BASE_URL', 'AI_API_KEY', 'GATETEST_AI_MODE', 'DATABASE_URL'];
    const savedEnv = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    try {
      for (const k of keys) delete process.env[k];
      process.env.DATABASE_URL = 'postgres://user:pass@127.0.0.1:5432/gatetest_test';
      Object.assign(process.env, envPatch);
      globalThis.fetch = fetchImpl;
      const healthDeep = loadTsRoute('app/lib/health-deep.ts', {
        'next/cache': { unstable_cache: (fn) => fn },
        '@/app/lib/db': { getDb: () => async () => [{ one: 1, last_activity: null, last: null }] },
        '@/app/lib/scan-queue-store': {
          getQueueStats: async () => ({ queued: 0, running: 0, done: 0, dead: 0, oldest_queued_age_s: null }),
        },
      });
      return await healthDeep.getRequiredCheckResults();
    } finally {
      globalThis.fetch = savedFetch;
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it('AI_BASE_URL loopback bridge 200 → ok; AI_API_KEY sends Bearer; 401 → down; 500 → not-checked', async () => {
    let seen = null;
    const ok = await runRequiredChecksWithEnv({ AI_BASE_URL: 'http://127.0.0.1:4141/v1' }, async (u, init) => {
      seen = { u, headers: init.headers };
      return { status: 200, text: async () => '{"data":[]}' };
    });
    assert.deepEqual([seen.u, 'Authorization' in seen.headers, ok.ai.status], ['http://127.0.0.1:4141/v1/models', false, 'ok']);

    const authed = await runRequiredChecksWithEnv(
      { AI_BASE_URL: 'https://gw.example.com/v1', AI_API_KEY: 'gw-bearer-fixture' },
      async (u, init) => { seen = { u, headers: init.headers }; return { status: 401, text: async () => '{}' }; },
    );
    assert.deepEqual([seen.headers.Authorization, authed.ai.status], ['Bearer gw-bearer-fixture', 'down']);

    const err500 = await runRequiredChecksWithEnv({ AI_BASE_URL: 'http://127.0.0.1:4141/v1' }, async () => ({ status: 500, text: async () => '{}' }));
    assert.equal(err500.ai.status, 'not-checked');
  });

  it('CONTROL: unsafe AI_BASE_URL or unset AI → down without fetch; ANTHROPIC_API_KEY takes precedence over AI_BASE_URL', async () => {
    const unsafe = await runRequiredChecksWithEnv({ AI_BASE_URL: 'http://evil.example.com/v1' }, async () => assert.fail('no fetch'));
    const unset = await runRequiredChecksWithEnv({}, async () => assert.fail('no fetch'));
    assert.deepEqual([unsafe.ai.status, unset.ai.status], ['down', 'down']);

    let hitUrl = '';
    const primaryKey = ['sk-ant-', 'fixture012345678901234567890123456789012'].join('');
    const both = await runRequiredChecksWithEnv(
      { ANTHROPIC_API_KEY: primaryKey, AI_BASE_URL: 'http://127.0.0.1:4141/v1' },
      async (u) => { hitUrl = u; return { status: 200, text: async () => '{}' }; },
    );
    assert.equal(both.ai.status, 'ok');
    assert.match(hitUrl, /\/v1\/models$/);
    assert.equal(hitUrl.startsWith('http://127.0.0.1:4141'), false);
  });
});

describe('openai-client: AI_BASE_URL gateway resolution, configuration, and calls', () => {
  it('resolveChatCompletionsUrl handles default, loopback http, https prefix, and rejects unsafe URLs', () => {
    const client = loadOpenAiClient();
    assert.equal(client.resolveChatCompletionsUrl({}), 'https://api.openai.com/v1/chat/completions');
    assert.equal(client.resolveChatCompletionsUrl({ AI_BASE_URL: 'http://127.0.0.1:4141/v1' }), 'http://127.0.0.1:4141/v1/chat/completions');
    assert.equal(client.resolveChatCompletionsUrl({ AI_BASE_URL: 'http://127.0.0.1:4141' }), 'http://127.0.0.1:4141/v1/chat/completions');
    assert.equal(client.resolveChatCompletionsUrl({ AI_BASE_URL: 'https://gw.example.com/ai' }), 'https://gw.example.com/ai/v1/chat/completions');
    for (const bad of UNSAFE_URLS.filter(Boolean)) {
      assert.equal(client.resolveChatCompletionsUrl({ AI_BASE_URL: bad }), null, `must reject: ${JSON.stringify(bad)}`);
    }
  });

  it('isOpenAiConfigured reflects OPENAI_API_KEY and valid AI_BASE_URL, and fails closed on unsafe AI_BASE_URL', () => {
    const client = loadOpenAiClient();
    assert.equal(client.isOpenAiConfigured({}), false);
    assert.equal(client.isOpenAiConfigured({ OPENAI_API_KEY: 'key-fixture-123' }), true);
    assert.equal(client.isOpenAiConfigured({ AI_BASE_URL: 'http://127.0.0.1:4141/v1' }), true);
    assert.equal(client.isOpenAiConfigured({ AI_BASE_URL: 'https://gw.example.com/ai' }), true);
    assert.equal(client.isOpenAiConfigured({ AI_BASE_URL: 'http://evil.example.com/v1' }), false);
    assert.equal(client.isOpenAiConfigured({ AI_BASE_URL: 'http://evil.example.com/v1', OPENAI_API_KEY: 'key-fixture-123' }), false);
  });

  it('openAiCall routes to gateway with redirect:error, never forwards OPENAI_API_KEY to AI_BASE_URL, and fails closed', async () => {
    const client = loadOpenAiClient();
    const keys = ['AI_BASE_URL', 'AI_API_KEY', 'OPENAI_API_KEY'];
    const saved = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
    const savedFetch = globalThis.fetch;
    try {
      for (const k of keys) delete process.env[k];
      process.env.AI_BASE_URL = 'http://127.0.0.1:4141/v1';
      process.env.OPENAI_API_KEY = 'must-not-leak-to-gateway';
      let seen = null;
      globalThis.fetch = async (url, init) => {
        seen = { url, headers: init.headers, redirect: init.redirect };
        return { ok: true, status: 200, text: async () => JSON.stringify({ choices: [{ message: { content: 'fixed' } }], usage: { prompt_tokens: 10, completion_tokens: 5 } }) };
      };
      const req = { model: 'gemini-4-neon-high', systemPrompt: 's', userPrompt: 'u', maxTokens: 64 };
      const r1 = await client.openAiCall(req);
      assert.deepEqual([r1.ok, r1.text, seen.url, seen.redirect, 'Authorization' in seen.headers], [true, 'fixed', 'http://127.0.0.1:4141/v1/chat/completions', 'error', false]);

      process.env.AI_API_KEY = 'gw-key-fixture';
      const r2 = await client.openAiCall(req);
      assert.deepEqual([r2.ok, seen.headers.Authorization], [true, 'Bearer gw-key-fixture']);

      process.env.AI_BASE_URL = 'https://10.77.0.5/v1';
      globalThis.fetch = async () => assert.fail('must not fetch unsafe URL');
      const r3 = await client.openAiCall(req);
      assert.deepEqual([r3.ok, r3.status], [false, 0]);
      assert.match(r3.rawError, /AI_BASE_URL/);

      delete process.env.AI_BASE_URL;
      delete process.env.AI_API_KEY;
      delete process.env.OPENAI_API_KEY;
      const r4 = await client.openAiCall(req);
      assert.equal(r4.ok, false);
      assert.match(r4.rawError, /OPENAI_API_KEY not configured/);
    } finally {
      globalThis.fetch = savedFetch;
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  });
});

describe('env-catalogue: AI_BASE_URL and AI_API_KEY catalogued cleanly without colliding console ids', () => {
  it('lists both under OPTIONAL with vendor-neutral reasons and unique round-tripping console ids', () => {
    assert.ok(catalogue.OPTIONAL.includes('AI_BASE_URL'));
    assert.ok(catalogue.OPTIONAL.includes('AI_API_KEY'));
    assert.ok(catalogue.OPTIONAL_WHY.AI_BASE_URL.length > 10 && catalogue.OPTIONAL_WHY.AI_API_KEY.length > 10);
    assert.equal(catalogue.catalogueId('ANTHROPIC_API_KEY'), 'AI_API_KEY');
    assert.equal(catalogue.nameForCatalogueId('AI_API_KEY'), 'ANTHROPIC_API_KEY');
    assert.equal(catalogue.catalogueId('AI_API_KEY'), 'AI_GATEWAY_API_KEY');
    assert.equal(catalogue.nameForCatalogueId('AI_GATEWAY_API_KEY'), 'AI_API_KEY');
    assert.equal(catalogue.catalogueId('AI_BASE_URL'), 'AI_BASE_URL');
    assert.equal(catalogue.nameForCatalogueId('AI_BASE_URL'), 'AI_BASE_URL');
  });
});
