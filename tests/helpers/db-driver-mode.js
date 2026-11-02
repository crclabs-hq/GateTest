'use strict';

/**
 * Which database driver a heavy test drives the site's SQL through
 * (GT-4.4, "the same suite is green on both drivers").
 *
 *   GT_DB_DRIVER unset | neon   the Neon HTTP driver, served by the shim over
 *                               the throwaway PostgreSQL (neon-http-shim.js)
 *   GT_DB_DRIVER=pg             the `pg` Pool straight at the throwaway
 *                               PostgreSQL's socket (db-driver.js)
 *
 * `startDbFixture(pg)` returns what a test needs in either mode: `url` (the
 * DATABASE_URL), `env` (extra env for a spawned site), `sql()` (a client from
 * the site's own factory), `proof()` (a positive control: the driver really
 * carried traffic) and `stop()`.
 */

const path = require('node:path');
const { startNeonHttpShim } = require('./neon-http-shim');

const MODES = ['neon', 'pg'];
const WEBSITE = path.join(__dirname, '..', '..', 'website');
const PRELOAD = path.join(__dirname, 'neon-fetch-preload.cjs');

function driverMode(env = process.env) {
  const m = env.GT_DB_DRIVER || 'neon';
  if (!MODES.includes(m)) throw new Error(`GT_DB_DRIVER must be one of ${MODES.join(', ')}, got "${m}"`);
  return m;
}

async function startDbFixture(pg, mode = driverMode()) {
  const driver = require(path.join(WEBSITE, 'app', 'lib', 'db-driver.js'));
  if (mode === 'pg') {
    return {
      mode,
      url: pg.url,
      env: {},
      sql: (options) => driver.createSql(pg.url, options),
      proof: async () => {
        const [r] = await pg.sql`SELECT count(*)::int AS n FROM pg_stat_activity WHERE application_name = 'gatetest-web'`;
        return r.n;
      },
      stop: async () => { await driver.closePools(); },
    };
  }
  const shim = await startNeonHttpShim(pg);
  const neonPkg = require(path.join(WEBSITE, 'node_modules', '@neondatabase', 'serverless'));
  neonPkg.neonConfig.fetchEndpoint = () => shim.endpoint;
  return {
    mode,
    url: shim.url,
    shim,
    env: {
      GT_NEON_DRIVER_ORIGIN: shim.driverOrigin,
      GT_NEON_SHIM_ORIGIN: shim.origin,
      NODE_OPTIONS: [process.env.NODE_OPTIONS, `--require ${JSON.stringify(PRELOAD)}`].filter(Boolean).join(' '),
    },
    sql: (options) => driver.createSql(shim.url, options),
    proof: async () => shim.stats.requests,
    stop: () => shim.stop(),
  };
}

module.exports = { driverMode, startDbFixture, MODES };
