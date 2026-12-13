'use strict';

/** Shared admin DB/JSON helpers for admin key and learning routes. */

const NO_STORE = Object.freeze({ 'cache-control': 'no-store' });

function tryOpenDb(getDb) {
  try {
    return getDb();
  } catch {
    return null;
  }
}

async function runConfidenceRefresh(sql, daysBack = 30) {
  const dissentStore = require('./dissent-store');
  const moduleConfidence = require('./module-confidence');
  await dissentStore.ensureDissentTable(sql);
  await moduleConfidence.ensureModuleConfidenceTable(sql);
  return moduleConfidence.refreshModuleConfidence({ sql, daysBack });
}

module.exports = { NO_STORE, tryOpenDb, runConfidenceRefresh };
