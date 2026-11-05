'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const { readOldestTransactionAge, OLDEST_TX_WARN_SECONDS } = require('../website/app/lib/db-health.js');

const fake = (rows) => async () => rows;
const denied = async () => { throw new Error('permission denied for view pg_stat_activity'); };

describe('readOldestTransactionAge', () => {
  it('reports the age read, rounded, with no warning under the threshold', async () => {
    assert.deepEqual(await readOldestTransactionAge(fake([{ seconds: 12.4 }])), { checked: true, seconds: 12, warn: false });
  });

  it('control: over the threshold warns; at it does not', async () => {
    const over = await readOldestTransactionAge(fake([{ seconds: OLDEST_TX_WARN_SECONDS + 1 }]));
    assert.equal(over.warn, true);
    const at = await readOldestTransactionAge(fake([{ seconds: OLDEST_TX_WARN_SECONDS }]));
    assert.equal(at.warn, false);
  });

  it('a denied read is not checked, never seconds 0', async () => {
    const r = await readOldestTransactionAge(denied);
    assert.equal(r.checked, false);
    assert.match(r.reason, /^not checked: .*denied/);
    assert.equal('seconds' in r, false);
  });

  it('control: an empty or garbage result is not checked, a real 0 is checked', async () => {
    for (const rows of [[], null, [{ seconds: null }], [{ seconds: 'x' }]]) {
      const r = await readOldestTransactionAge(fake(rows));
      assert.equal(r.checked, false, JSON.stringify(rows));
    }
    assert.deepEqual(await readOldestTransactionAge(fake([{ seconds: 0 }])), { checked: true, seconds: 0, warn: false });
  });
});
