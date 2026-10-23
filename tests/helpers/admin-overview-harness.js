'use strict';
/**
 * Shared harness for the admin Overview tests (tests/admin-overview-model
 * .test.js and tests/admin-overview-verdict.test.js). The website's own
 * `typescript` loads the .ts/.tsx modules (same harness as
 * tests/admin-primitives.test.js) and the fixtures build a fully-ok set of
 * panels that each test overrides one at a time. One definition, so the two
 * files cannot drift (Doctrine #4). Nothing here skips.
 *
 * Call `restore()` from the test file's after().
 */

const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');

const WEB = path.join(__dirname, '..', '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));

const saved = {};
for (const ext of ['.ts', '.tsx']) {
  saved[ext] = Module._extensions[ext];
  Module._extensions[ext] = (mod, filename) => {
    const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
      fileName: filename,
    });
    mod._compile(outputText, filename);
  };
}

function restore() {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
}

const model = require(path.join(APP, 'lib', 'admin-overview-model.ts'));
const { verdictFromPanels, verdictForFailedRead, VERDICT_RULES } = require(path.join(APP, 'lib', 'admin-verdict.ts'));
const { buildNextActions } = require(path.join(APP, 'lib', 'admin-next-actions.ts'));
const { overviewView, panelView, cannotTellOf, readPartOf } = require(path.join(APP, 'admin', 'overview', 'panel-view.ts'));
const catalogue = require(path.join(APP, 'lib', 'env-catalogue.js'));
// The queue store's own "stuck in running" threshold — one definition, imported.
const { STUCK_RUNNING_MINUTES } = require(path.join(APP, 'lib', 'scan-queue-store.js'));
const STUCK_S = STUCK_RUNNING_MINUTES * 60;
const worker = (q) => model.classifyWorker(q, NOW, STUCK_S);

const NOW = Date.UTC(2026, 9, 15, 12, 0, 0);
const ago = (s) => new Date(NOW - s * 1000).toISOString();
const H = 3600;

const queue = (over = {}) => ({
  lastActivityAt: ago(300),
  lastDeliveryAt: ago(600),
  waiting: 0,
  running: 0,
  oldestWaitingSeconds: null,
  oldestRunningSeconds: null,
  doneInWindow: 12,
  deadInWindow: 0,
  ...over,
});
const ingress = { gitHubApp: true, gluecron: true };
const secretsOk = () => model.secretsFromCatalogue(catalogue.catalogueEntries().map(entry), () => 'set');
function entry(e) {
  return { name: e.name, id: catalogue.catalogueId(e.name), tier: e.tier, why: e.why || '' };
}

/** All seven panels read ok, gate path live. Override any one to test a branch. */
function panels(over = {}) {
  const s = secretsOk();
  const q = queue();
  return {
    readiness: model.okRead(model.readinessFromSecrets(s)),
    queue: model.okRead(q),
    worker: worker(q),
    deliveries: model.classifyDeliveries(q.lastDeliveryAt, ingress, NOW),
    scans: model.okRead({ today: 3, thisWeek: 40, totalScans: 900, completedScans: 850, billedUsd: 1234, avgScore: 81, totalCustomers: 30 }),
    integrations: model.okRead({
      gitHubAppConfigured: true,
      gluecronConfigured: true,
      marketplace: model.okRead({ activeInstalls: 3, lastEventAt: ago(2 * 86400) }),
      tallrig: model.okRead({ lastEventType: 'deploy.succeeded', lastEventAt: ago(H) }),
    }),
    secrets: model.okRead(s),
    ...over,
  };
}

module.exports = {
  WEB, APP, restore, model, verdictFromPanels, verdictForFailedRead, VERDICT_RULES, buildNextActions,
  overviewView, panelView, cannotTellOf, readPartOf, catalogue, STUCK_RUNNING_MINUTES, STUCK_S, worker, NOW, ago, H, queue, ingress,
  secretsOk, entry, panels,
};
