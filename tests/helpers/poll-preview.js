'use strict';
/**
 * The real poll route (GET /api/scan/request/:id, ADR-010 stage 3 / GT-F.116) over a queue row, with the queue read and the
 * database doubled, so a test sees the status and headers the route itself sends for a finished free-suite scan.
 */
const { loadRoute } = require('./route-harness');
const { loadTsTree } = require('./load-ts-tree');
const { loadRecordingClient, setHostEnv, fastClient } = require('./recording-host-client');

function pollRoute(body) {
  return loadRoute('website/app/api/scan/request/[id]/route.ts', {
    '@/app/lib/db': { getDb: () => () => null },
    '@/app/lib/scan-request-handlers': { handleScanRequestGet: async () => ({ status: 200, headers: {}, body }) },
  }).GET({ headers: { get: () => '198.51.100.54' } }, { params: Promise.resolve({ id: 'req:preview:x' }) });
}

/** A finished free-suite row (scan_queue result_json) polled through the route. */
const pollPreview = (result) => pollRoute({ state: 'completed', repository: 'github.com/o/r', result });

/**
 * A Merjax repo the host does not call public, run through the worker's read (runScan, gatePublicMerjax) and polled:
 * { body, log } where log is every request the worker made to a git host (none: a private repository is never read).
 */
async function refusedPoll() {
  const restore = setHostEnv({ pat: false });
  try {
    const { client, log } = loadRecordingClient({ glcAnswer: () => 200 });
    const { runScan } = loadTsTree('app/lib/scan-executor.ts', {
      './db': { getDb: () => { throw new Error('no database'); } },
      // A Merjax repository is read only when the host itself calls it public (gatePublicMerjaxRepo); the host here says private.
      './gluecron-client': { ...fastClient(client), gatePublicMerjaxRepo: async () => ({ state: 'private' }) },  // retired-ok: compatibility identifier
      './scan-engine-dispatch': { CLI_ENGINE_TIERS: new Set(['quick']), runEngineForTier: async () => ({ engineUsed: 'cli', modules: [], findings: [], totalIssues: 0 }) },
    });
    const result = await runScan('https://merjax.com/acme/r', 'quick', { freeSuite: true, credential: { token: '', source: 'anonymous' }, gatePublicMerjax: true });
    const res = await pollRoute({ state: 'not_checked', repository: 'merjax.com/acme/r', result: { reason: result.notCheckedReason } });
    return { body: await res.json(), log, notCheckedReason: result.notCheckedReason };
  } finally { restore(); }
}

module.exports = { pollPreview, refusedPoll };
