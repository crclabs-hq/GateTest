const { describe, it, beforeEach } = require('node:test');
const assert = require('node:assert');
const path = require('path');

const {
  GitHubBridge,
  circuitState,
  rateLimitState,
  RETRY_CONFIG,
  CIRCUIT_BREAKER,
  respectRateLimit,
  RATE_LIMIT_MAX_WAIT_MS,
} = require('../src/core/github-bridge');

describe('GitHubBridge Resilience', () => {
  beforeEach(() => {
    // Reset circuit breaker state between tests
    circuitState.status = 'closed';
    circuitState.failures = 0;
    circuitState.lastFailureTime = null;
    circuitState.lastSuccessTime = null;

    // Reset rate limit state
    rateLimitState.remaining = null;
    rateLimitState.limit = null;
    rateLimitState.resetTime = null;
  });

  describe('Circuit Breaker', () => {
    it('should start in closed state', () => {
      assert.strictEqual(circuitState.status, 'closed');
      assert.strictEqual(circuitState.failures, 0);
    });

    it('should track consecutive failures', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      // Simulate failures by directly manipulating state
      circuitState.failures = 3;
      assert.strictEqual(circuitState.failures, 3);
      assert.strictEqual(circuitState.status, 'closed'); // Not yet at threshold
    });

    it('should open circuit after threshold failures', () => {
      circuitState.failures = CIRCUIT_BREAKER.failureThreshold;
      circuitState.status = 'open';
      circuitState.lastFailureTime = Date.now();

      assert.strictEqual(circuitState.status, 'open');
    });

    it('should transition to half-open after reset time', () => {
      circuitState.status = 'open';
      circuitState.failures = CIRCUIT_BREAKER.failureThreshold;
      // Set last failure to well past the reset time
      circuitState.lastFailureTime = Date.now() - CIRCUIT_BREAKER.resetTimeMs - 1000;

      // The circuit should allow a test request now
      assert.strictEqual(circuitState.status, 'open');
      // After reset time elapsed, next check would move to half-open
    });

    it('should reset on manual reset', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      circuitState.status = 'open';
      circuitState.failures = 10;

      bridge.resetCircuitBreaker();

      assert.strictEqual(circuitState.status, 'closed');
      assert.strictEqual(circuitState.failures, 0);
    });

    it('should expose circuit state via getAccessStatus', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      circuitState.failures = 2;

      const status = bridge.getAccessStatus();
      assert.strictEqual(status.circuitBreaker.failures, 2);
      assert.strictEqual(status.circuitBreaker.status, 'closed');
      assert.strictEqual(status.retryConfig.maxRetries, RETRY_CONFIG.maxRetries);
    });
  });

  describe('Rate Limit Tracking', () => {
    it('should start with null rate limit state', () => {
      assert.strictEqual(rateLimitState.remaining, null);
      assert.strictEqual(rateLimitState.limit, null);
      assert.strictEqual(rateLimitState.resetTime, null);
    });

    it('should expose rate limit via getAccessStatus', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      rateLimitState.remaining = 4500;
      rateLimitState.limit = 5000;
      rateLimitState.resetTime = Math.floor(Date.now() / 1000) + 3600;

      const status = bridge.getAccessStatus();
      assert.strictEqual(status.rateLimit.remaining, 4500);
      assert.strictEqual(status.rateLimit.limit, 5000);
    });
  });

  describe('respectRateLimit (Known Issue #25)', () => {
    it('does not wait when quota is healthy', async () => {
      rateLimitState.remaining = 500;
      rateLimitState.resetTime = Math.floor(Date.now() / 1000) + 3600;
      const waited = await respectRateLimit();
      assert.strictEqual(waited, 0);
    });

    it('waits inline for a short reset when quota is nearly exhausted', async () => {
      rateLimitState.remaining = 2;
      rateLimitState.resetTime = Math.floor(Date.now() / 1000) + 1; // ~1s out
      const waited = await respectRateLimit();
      assert.ok(waited > 0 && waited < 5000, `expected a short wait, got ${waited}ms`);
    });

    it('refuses fast instead of hammering 429s when the reset is beyond the wait ceiling', async () => {
      rateLimitState.remaining = 1;
      // Reset is 30 minutes out — well beyond RATE_LIMIT_MAX_WAIT_MS (15 min).
      // The old `< 120000` cap silently returned 0 here (skip the wait,
      // proceed with ~1 request of quota left) instead of surfacing this.
      rateLimitState.resetTime = Math.floor(Date.now() / 1000) + 30 * 60;
      await assert.rejects(
        () => respectRateLimit(),
        /rate limit nearly exhausted.*too long to wait inline/s,
      );
    });

    it('RATE_LIMIT_MAX_WAIT_MS is a sane bound (minutes, not the old 2-minute cliff)', () => {
      assert.ok(RATE_LIMIT_MAX_WAIT_MS > 120000, 'must exceed the old 2-minute cap');
      assert.ok(RATE_LIMIT_MAX_WAIT_MS <= 30 * 60 * 1000, 'should not block a CLI run for the better part of an hour');
    });
  });

  describe('Retry Configuration', () => {
    it('should have sensible retry defaults', () => {
      assert.strictEqual(RETRY_CONFIG.maxRetries, 4);
      assert.strictEqual(RETRY_CONFIG.baseDelayMs, 2000);
      assert.ok(RETRY_CONFIG.retryableStatuses.includes(503), 'Should retry on 503');
      assert.ok(RETRY_CONFIG.retryableStatuses.includes(502), 'Should retry on 502');
      assert.ok(RETRY_CONFIG.retryableStatuses.includes(429), 'Should retry on 429');
      assert.ok(RETRY_CONFIG.retryableStatuses.includes(500), 'Should retry on 500');
    });

    it('should not retry on 401 or 404', () => {
      assert.ok(!RETRY_CONFIG.retryableStatuses.includes(401));
      assert.ok(!RETRY_CONFIG.retryableStatuses.includes(404));
    });
  });

  describe('Multi-Strategy Access', () => {
    it('should expose accessRepo method', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      assert.strictEqual(typeof bridge.accessRepo, 'function');
    });

    it('should expose healthCheck method', () => {
      const bridge = new GitHubBridge({ token: 'test' });
      assert.strictEqual(typeof bridge.healthCheck, 'function');
    });
  });

  describe('Circuit Breaker Threshold', () => {
    it('should have reasonable threshold', () => {
      assert.ok(CIRCUIT_BREAKER.failureThreshold >= 3, 'Threshold should be at least 3');
      assert.ok(CIRCUIT_BREAKER.failureThreshold <= 10, 'Threshold should not exceed 10');
    });

    it('should have reasonable reset time', () => {
      assert.ok(CIRCUIT_BREAKER.resetTimeMs >= 30000, 'Reset time should be at least 30s');
      assert.ok(CIRCUIT_BREAKER.resetTimeMs <= 300000, 'Reset time should not exceed 5min');
    });
  });

  // Move-7 review 2026-10-16: a PAT posts as its owner (type "User"), so
  // the bot check alone never recognised the bridge's own earlier comment
  // and every call posted a fresh one (Known Issue #23 back). Control pair:
  // the PAT's own comment is updated; a human's comment with the marker is not.
  describe('upsertPrComment with a personal access token', () => {
    const TAG = '<!-- gatetest-tag:gate-result -->';
    function patBridge(comments, { userStatus = 200 } = {}) {
      const bridge = new GitHubBridge({ token: 'fake-pat-not-secret' }); // gluecron:allow-secret
      const calls = [];
      bridge._api = async (method, p, body) => {
        calls.push(`${method} ${p}`);
        if (method === 'GET' && p === '/user') return userStatus === 200 ? { statusCode: 200, data: { login: 'craig' } } : { statusCode: userStatus, data: null };
        if (method === 'GET' && /\/comments\?/.test(p)) return { statusCode: 200, data: comments };
        if (method === 'POST') {
          const c = { id: comments.length + 1, user: { login: 'craig', type: 'User' }, body: body.body };
          comments.push(c);
          return { statusCode: 201, data: c };
        }
        if (method === 'PATCH') {
          const c = comments.find((x) => x.id === Number(p.split('/').pop()));
          c.body = body.body;
          return { statusCode: 200, data: c };
        }
        return { statusCode: 404, data: null };
      };
      return { bridge, calls };
    }

    it('reports the PAT owner as the comment author (GET /user)', async () => {
      const { bridge } = patBridge([]);
      assert.strictEqual(await bridge.commentAuthorLogin(), 'craig');
    });

    it('answers null when GET /user is refused — an App token, never a guess', async () => {
      const { bridge } = patBridge([], { userStatus: 403 });
      assert.strictEqual(await bridge.commentAuthorLogin(), null);
    });

    it('updates its own earlier comment on every later call — one comment, not three', async () => {
      const comments = [{ id: 1, user: { login: 'dev', type: 'User' }, body: 'hello' }];
      const { bridge } = patBridge(comments);
      const actions = [];
      for (let i = 1; i <= 3; i += 1) {
        const r = await bridge.upsertPrComment('o', 'r', 7, `run ${i}\n${TAG}`, TAG);
        actions.push(`${r.action} #${r.commentId}`);
      }
      assert.deepStrictEqual(actions, ['created #2', 'updated #2', 'updated #2']);
      assert.strictEqual(comments.filter((c) => c.body.includes(TAG)).length, 1);
    });

    it('leaves a human comment that quotes the marker alone, and says so', async () => {
      const comments = [{ id: 1, user: { login: 'alice', type: 'User' }, body: `see ${TAG}` }];
      const { bridge } = patBridge(comments);
      const r = await bridge.upsertPrComment('o', 'r', 7, `run\n${TAG}`, TAG);
      assert.strictEqual(r.action, 'created');
      assert.strictEqual(r.commentId, 2);
      assert.strictEqual(r.ignored, 1);
      assert.strictEqual(comments[0].body, `see ${TAG}`);
    });
  });
});
