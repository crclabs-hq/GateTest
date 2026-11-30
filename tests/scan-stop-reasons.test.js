'use strict';

/**
 * A dead or not-checked queue row always says why, and an engine stop names the module that was in flight.
 * Control pair: a stop WITH module evidence names it; a stop without says so and invents nothing; a non-engine
 * result is left byte-for-byte alone. Containment itself (child heap exhaustion never ends the parent) is pinned in
 * scan-oom-isolation.test.js; this file pins the reasons written to the row.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const path = require('node:path');

const lib = (f) => path.resolve(__dirname, '..', 'website', 'app', 'lib', f);
const { engineStopDetail, withStopDetail } = require(lib('scan-stop-detail.js'));
const store = require(lib('scan-queue-store.js'));

const oomMeta = { engineReason: 'engine:out-of-memory', inFlightModule: { name: 'ssrf' }, childHeapMb: 512 };

function recordingSql() {
  const calls = [];
  const sql = (strings, ...values) => { calls.push({ text: strings.join('?'), values }); return Promise.resolve([{ id: 7 }]); };
  return { sql, calls };
}

describe('engine stop detail', () => {
  it('names the module and heap on an out-of-memory stop', () => {
    assert.strictEqual(engineStopDetail(oomMeta), 'engine ran out of memory in module ssrf (heap 512 MB)');
    assert.strictEqual(
      withStopDetail('[terminal] The scan ran out of memory', { engineMeta: oomMeta }),
      '[terminal] engine ran out of memory in module ssrf (heap 512 MB): The scan ran out of memory',
    );
  });

  it('says plainly when no module was in flight (control)', () => {
    assert.strictEqual(
      engineStopDetail({ engineReason: 'engine:crashed' }),
      'engine crashed (no module was in flight)',
    );
  });

  it('leaves non-engine results alone (control)', () => {
    assert.strictEqual(withStopDetail('boom', { engineMeta: {} }), 'boom');
    assert.strictEqual(withStopDetail('boom', null), 'boom');
    assert.strictEqual(engineStopDetail({ engineReason: 'not-a-reason' }), '');
  });
});

describe('not_checked rows carry a reason', () => {
  it('markNotChecked writes the reason to last_error', async () => {
    const { sql, calls } = recordingSql();
    await store.markNotChecked(7, 'web-runtime:not-configured', sql, {});
    const text = calls[0].text;
    assert.ok(!/last_error = NULL/.test(text), 'last_error is never nulled on a not_checked transition');
    assert.match(text, /last_error = \?/);
    assert.ok(calls[0].values.includes('web-runtime:not-configured'));
  });

  it('no UPDATE in the store sets not_checked with a NULL last_error', () => {
    const src = require('node:fs').readFileSync(lib('scan-queue-store.js'), 'utf8');
    const blocks = src.split("SET status = 'not_checked'").slice(1);
    assert.ok(blocks.length >= 2, 'both not_checked writers are found');
    for (const b of blocks) assert.ok(!/^[^;]*?last_error = NULL/.test(b.slice(0, 400)), 'a not_checked writer nulls last_error');
  });
});
