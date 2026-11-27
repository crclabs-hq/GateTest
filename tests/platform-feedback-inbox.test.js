'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const {
  FEEDBACK_LABEL,
  readPlatformFeedbackInbox,
  describeInbox,
} = require('../src/core/platform-feedback-inbox');
const { main } = require('../scripts/ops/platform-feedback-inbox');

function mockRes(status, body) {
  return {
    status,
    ok: status >= 200 && status < 300,
    async json() {
      return body;
    },
  };
}

describe('platform-feedback-inbox — control pairs (Doctrine #1 three-state honesty)', () => {
  it('returns open_feedback (exit 1) sorted oldest-first for platform-feedback issues and excludes [AI] noise and PRs', async () => {
    let seenUrl = '';
    const fetchImpl = async (url) => {
      seenUrl = url;
      return mockRes(200, [
        {
          number: 30105,
          title: 'False positive in authBypass on Merjax webhooks',
          labels: [{ name: FEEDBACK_LABEL }],
          user: { login: 'ccantynz' },
          created_at: '2026-11-27T10:00:00Z',
          html_url: 'https://merjax.com/ccantynz/gatetest/issues/30105',
        },
        {
          number: 30101,
          title: 'Timeout on 4000+ file diff-scoped PR scan',
          labels: [{ name: FEEDBACK_LABEL }, { name: 'bug' }],
          user: { login: 'ccantynz' },
          created_at: '2026-11-27T09:00:00Z',
          html_url: 'https://merjax.com/ccantynz/gatetest/issues/30101',
        },
        {
          number: 30074,
          title: '[AI] SQL Injection Risk found in scripts/ops/trainer-dated-reports.sh',
          labels: [{ name: 'ai-detected' }],
          user: { login: 'ccantynz' },
        },
        {
          number: 10568,
          title: 'PR accidentally returned by issues endpoint',
          labels: [{ name: FEEDBACK_LABEL }],
          pull_request: { url: 'https://merjax.com/ccantynz/gatetest/pulls/10568' },
        },
      ]);
    };

    const result = await readPlatformFeedbackInbox({ pat: 'tok', fetchImpl });
    assert.match(seenUrl, /labels=platform-feedback/);
    assert.equal(result.state, 'open_feedback');
    assert.equal(result.count, 2);
    assert.deepEqual(result.issues.map((i) => i.number), [30101, 30105]);

    const desc = describeInbox(result);
    assert.equal(desc.code, 1);
    assert.match(desc.line, /#30101/);
    assert.match(desc.line, /#30105/);
    assert.doesNotMatch(desc.line, /#30074/);
    assert.doesNotMatch(desc.line, /#10568/);
  });

  it('returns ok (exit 0) when verified open list has zero platform-feedback issues', async () => {
    const fetchImpl = async () => mockRes(200, []);
    const result = await readPlatformFeedbackInbox({ pat: 'tok', fetchImpl });
    assert.equal(result.state, 'ok');
    assert.equal(result.count, 0);
    assert.equal(describeInbox(result).code, 0);
  });

  it('fails honest as not_checked (exit 3) when no forge token is configured', async () => {
    const result = await readPlatformFeedbackInbox({ pat: '' });
    assert.equal(result.state, 'not_checked');
    assert.equal(result.code, 'no_forge_token');
    assert.equal(result.count, null);
    assert.equal(describeInbox(result).code, 3);
  });

  it('fails honest as not_checked (exit 3) on HTTP 401/500, network error, or malformed JSON', async () => {
    const r401 = await readPlatformFeedbackInbox({ pat: 'tok', fetchImpl: async () => mockRes(401, {}) });
    assert.equal(r401.state, 'not_checked');
    assert.equal(r401.code, 'auth_refused');
    assert.equal(describeInbox(r401).code, 3);

    const r500 = await readPlatformFeedbackInbox({ pat: 'tok', fetchImpl: async () => mockRes(500, {}) });
    assert.equal(r500.state, 'not_checked');
    assert.equal(describeInbox(r500).code, 3);

    const rNet = await readPlatformFeedbackInbox({
      pat: 'tok',
      fetchImpl: async () => { throw new Error('ECONNREFUSED'); },
    });
    assert.equal(rNet.state, 'not_checked');
    assert.match(rNet.reason, /ECONNREFUSED/);

    const rBad = await readPlatformFeedbackInbox({ pat: 'tok', fetchImpl: async () => mockRes(200, { error: 'bad' }) });
    assert.equal(rBad.state, 'not_checked');
    assert.equal(rBad.code, 'malformed');
  });

  it('CLI supports --json and plain output with matching exit codes', async () => {
    let buf = '';
    const out = { write: (s) => { buf += s; } };
    const code = await main(
      ['--json', '--repo', 'ccantynz/gatetest'],
      out,
      async () => ({ state: 'ok', code: null, repo: 'ccantynz/gatetest', label: FEEDBACK_LABEL, count: 0, issues: [] })
    );
    assert.equal(code, 0);
    const parsed = JSON.parse(buf);
    assert.equal(parsed.state, 'ok');
    assert.equal(parsed.count, 0);
  });
});
