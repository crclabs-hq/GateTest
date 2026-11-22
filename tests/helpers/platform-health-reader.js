'use strict';

/**
 * The real website/app/lib/platform-health-read.ts (the ONE reader of the health verdict that
 * /api/platform-status and /api/status share), loaded with its data sources stubbed. A route
 * test passes `loadHealthReader({...})` as the `@/app/lib/platform-health-read` mock, so the
 * route under test runs the real verdict code over the readings the test chooses.
 */

const { loadTsRoute } = require('./load-ts-route');

/**
 * @param {{ required?: Record<string, unknown>, throws?: boolean, backups?: object }} [o]
 *   required: the required-check results (db, queue, ai) the cache would return
 */
function loadHealthReader(o = {}) {
  const compose = require('../../website/app/lib/health-composite.js').composeHealth;
  return loadTsRoute('app/lib/platform-health-read.ts', {
    '@/app/lib/backup-status': { readBackupStatus: () => o.backups || { status: 'ok' } },
    '@/app/lib/control/stores/self-scan': { latest: async () => ({ persistence: { state: 'ok' }, run: null }) },
    '@/app/lib/health-deep': {
      getRequiredCheckResults: async () => { if (o.throws) throw new Error('cache layer down'); return o.required || {}; },
      composeHealth: compose,
    },
  });
}

module.exports = { loadHealthReader };
