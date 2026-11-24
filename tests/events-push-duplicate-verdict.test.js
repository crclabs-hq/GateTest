'use strict';
// A repeated event id is answered with the stored verdict or state (Merjax gluecron-com-50).
// Examples live in docs/contracts/events-push-duplicate.v1.json. Control pair: a done row for the
// same repository returns a verdict that deep-equals the callback builder's; a done row for another
// repository returns none.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { processPushEvent } = require('../website/app/lib/events-push.js');
const { buildGluecronPayload, eventIdArgOf } = require('../website/app/lib/gluecron-callback.js');

const CONTRACT = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'contracts', 'events-push-duplicate.v1.json'), 'utf8'));
const SECRET = 'test-emitter-secret-0123456789abcdef';
const SHA = 'a1b2c3d4e5f60718293a4b5c6d7e8f9012345678';

async function post(example) {
  const body = JSON.stringify({ eventId: CONTRACT.eventId, eventType: 'push.received', repository: example.requestRepository, sha: SHA, ref: 'refs/heads/main', emittedAt: '2026-11-19T08:00:00.000Z', source: 'gluecron' });
  const quiet = console.error;
  console.error = () => {};
  try {
    return await processPushEvent({
      rawBody: body,
      signatureHeader: null,
      authorizationHeader: `Bearer ${SECRET}`,
      env: { GLUECRON_EMITTER_SECRET: SECRET },
      sql: async () => [],
      queueStore: {
        getQueueDepth: async () => 0,
        enqueueScan: async () => ({ duplicate: true }),
        getScanByEventId: async () => {
          if (example.readError) throw new Error('boom');
          return example.row || null;
        },
      },
    });
  } finally {
    console.error = quiet;
  }
}

describe('events-push duplicate answer', () => {
  for (const ex of CONTRACT.examples) {
    it(ex.name, async () => {
      const res = await post(ex);
      assert.strictEqual(res.status, 200);
      const expected = { ...ex.expect };
      if (expected.verdict === 'buildGluecronPayload(row)') {
        expected.verdict = buildGluecronPayload({ repository: ex.row.repository, sha: ex.row.sha, ref: ex.row.ref, scanResult: ex.row.result_json, ...eventIdArgOf(ex.row) });
      }
      assert.deepStrictEqual(res.body, expected);
    });
  }
  it('never carries the raw result_json or a verdict for a non-done state', async () => {
    for (const ex of CONTRACT.examples) {
      const res = await post(ex);
      assert.ok(!('result_json' in res.body));
      if (res.body.state !== 'done') assert.ok(!('verdict' in res.body));
    }
  });
});
