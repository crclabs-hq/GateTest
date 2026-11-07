'use strict';

/**
 * The schema section of /api/platform-status (ADR-003 stage 3): one cached read of
 * the ledger through the runner's plan. It never runs DDL and never throws.
 *
 *   { version, latest, status: 'current' | 'behind' | 'not_checked', reason? }
 *
 * `version` is the highest applied migration and `latest` the highest file the
 * deployed build carries; 'behind' means files are pending (the deploy applies
 * them before the restart, so 'behind' on a live site is a finding). The answer is
 * cached for CACHE_MS so a status poll costs one query a minute at most, and a
 * failed read is cached too (a down database is not hammered by its own monitor).
 */

const fs = require('node:fs');
const path = require('node:path');
const { planMigrations } = require('./runner');

const CACHE_MS = 30 * 1000;
const READ_TIMEOUT_MS = 2500;
let cached = null; // { at, value }; a read memo, not request state: recomputed on expiry

function schemaDir(cwd = process.cwd()) {
  return [path.join(cwd, 'migrations', 'schema'), path.join(cwd, 'website', 'migrations', 'schema')]
    .find((d) => fs.existsSync(d)) || null;
}

function notChecked(reason) {
  return { version: null, latest: null, status: 'not_checked', reason: `not checked: ${reason}` };
}

function fromPlan(plan) {
  if (plan.status === 'not_checked') {
    return { version: plan.current || null, latest: plan.latest || null, status: 'not_checked', reason: `not checked: ${plan.notChecked.join('; ')}` };
  }
  return { version: plan.current, latest: plan.latest, status: plan.status === 'current' ? 'current' : 'behind' };
}

/**
 * `getAdapter` returns the runner adapter, or throws when there is no database.
 * @param {{ getAdapter?: () => any, dir?: string | null, now?: number, force?: boolean }} [opts]
 */
async function readSchemaStatus({
  getAdapter = () => { throw new Error('no database adapter supplied'); },
  dir = schemaDir(),
  now = Date.now(),
  force = false,
} = {}) {
  if (!force && cached && now - cached.at < CACHE_MS) return cached.value;
  let value;
  try {
    if (!dir) {
      value = notChecked('the migrations directory is not part of this build');
    } else {
      const adapter = getAdapter();
      let timer;
      const timeout = new Promise((resolve) => {
        timer = setTimeout(() => resolve({ status: 'not_checked', current: 0, latest: 0, notChecked: ['database read timed out'] }), READ_TIMEOUT_MS);
      });
      const plan = await Promise.race([planMigrations(adapter, dir), timeout]).finally(() => clearTimeout(timer));
      value = fromPlan(plan);
    }
  } catch (err) {
    value = notChecked(`no database connection (${String(err && err.message).slice(0, 80)})`);
  }
  cached = { at: now, value };
  return value;
}

function resetSchemaStatusCache() { cached = null; }

module.exports = { readSchemaStatus, resetSchemaStatusCache, schemaDir, CACHE_MS };
