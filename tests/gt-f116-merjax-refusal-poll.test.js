'use strict';
/**
 * GT-F.116: the free preview is enqueue-and-poll. The worker never reads a Merjax repo the host does not call public, and the poll
 * route says the sign-in notice (read-coverage.js); the poll route's 503 busy answer keeps its Retry-After. Helper: helpers/poll-preview.js.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { pollPreview, refusedPoll } = require('./helpers/poll-preview');

describe('GT-F.116: the poll route over a finished free-suite row', () => {
  it('a Merjax repo the host calls private: not checked by the worker, the sign-in notice from the poll, no host read', async () => {
    const r = await refusedPoll();
    assert.equal(r.notCheckedReason, 'git-host:merjax-private');
    assert.equal(r.body.code, 'private_repo_sign_in');
    assert.match(r.body.error, /needs sign-in to read/);
    assert.deepEqual([r.log.gluecron.length, r.log.github.length], [0, 0]);  // retired-ok: compatibility identifier
  });

  it('an empty run: 503 not_checked with a Retry-After of 30 seconds; CONTROL: a run that scanned something has none', async () => {
    const res = await pollPreview({ status: 'complete', modules: [], engineMeta: { gateStatus: 'NOT_CHECKED', engineReason: 'engine:busy' } });
    assert.equal(res.status, 503);
    assert.equal(res.headers.get('Retry-After'), '30');
    assert.equal((await res.json()).reason, 'busy');
    const ok = await pollPreview({ status: 'complete', modules: [{ name: 'syntax', status: 'passed', issues: 0 }], duration: 1 });
    assert.equal(ok.status, 200);
    assert.equal(ok.headers.get('Retry-After'), null);
  });
});
