'use strict';

// GT-F.104 / D-C: a blank GATETEST_DAILY_API_BUDGET_USD is NOT CHECKED, so a test that
// exercises the allowed path of a server-key caller sets the decided $10 ceiling and a
// ledger that reads $0 spent. One definition for every such test (Doctrine #4).
const Module = require('node:module');
const schemaLedger = require('./schema-ledger');

function sqlDouble() {
  const sql = (strings) => {
    const text = (typeof strings === 'string' ? strings : strings.join('?')).replace(/\s+/g, ' ').trim();
    if (/^INSERT INTO usage_events/i.test(text)) return Promise.resolve([{ id: 1 }]);
    return Promise.resolve([]);
  };
  sql.query = (text) => sql(String(text));
  return sql;
}

/** Set the $10 ceiling and answer every Neon load with an empty ledger. Returns a restore function. */
function allowServerSpend({ usd = '10' } = {}) {
  const saved = { b: process.env.GATETEST_DAILY_API_BUDGET_USD, d: process.env.DATABASE_URL };
  process.env.GATETEST_DAILY_API_BUDGET_USD = usd;
  if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://u:p@ep-fake.neon.tech/db';
  schemaLedger.at(1);
  const realLoad = Module._load;
  Module._load = function load(request, ...rest) {
    if (request === '@neondatabase/serverless') return { neon: () => sqlDouble() };
    return realLoad.call(this, request, ...rest);
  };
  return () => {
    Module._load = realLoad;
    schemaLedger.reset();
    if (saved.b === undefined) delete process.env.GATETEST_DAILY_API_BUDGET_USD; else process.env.GATETEST_DAILY_API_BUDGET_USD = saved.b;
    if (saved.d === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved.d;
  };
}

module.exports = { allowServerSpend };
