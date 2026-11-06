'use strict';

/**
 * A fake migration ledger for store tests (ADR-003 stage 3). A converted store asks
 * requireSchema(1) before touching its tables; a unit test says what the ledger answers.
 *
 *   const ledger = require('./helpers/schema-ledger');
 *   beforeEach(() => ledger.at(1));    // schema current: the store proceeds
 *   afterEach(() => ledger.reset());
 *   ledger.at(0);                      // behind: the store must answer not-checked
 */

const gate = require('../../website/app/lib/migrate/require-schema');

function adapterAt(version) {
  return {
    async query() { return version === 'unreadable' ? Promise.reject(new Error('connection refused')) : [{ version }]; },
    async transaction() { throw new Error('a store must never run DDL'); },
  };
}

module.exports = {
  at: (version) => gate.useAdapterForTests(adapterAt(version)),
  unreadable: () => gate.useAdapterForTests(adapterAt('unreadable')),
  reset: () => gate.useAdapterForTests(null),
};
