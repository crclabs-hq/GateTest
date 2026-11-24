'use strict';

/**
 * Worker-thread entry for the hosted scan engine (ADR-010 interim step).
 *
 * `runFullEngineOffThread` (cli-engine-runner.js) starts this file in a
 * `node:worker_threads` Worker so the engine's synchronous work (it walks and
 * regex-scans thousands of files, 38 s for a 4,000-file repository) never
 * holds the web process's event loop. Measured 2026-11-15: while an engine run
 * held the loop, POST /api/events/push waited 20 s and 60 s.
 *
 * Protocol (all data is structured-cloneable):
 *   parent -> worker   workerData: the runFullEngine options, minus onModuleEnd
 *   worker -> parent   { type: 'ready' }                  the engine code loaded
 *                      { type: 'progress', name }         a module started (name only)
 *                      { type: 'module', envelope }       one per finished module
 *                      { type: 'done', result }           runFullEngine's return
 *                      { type: 'error', name, message }   runFullEngine threw
 * A failure to load cli-engine-runner.js throws at the top of this file, before
 * 'ready': the parent reads that as "the worker could not start".
 *
 * Same process, same uid, same memory as the web server: this removes the
 * event-loop stall only. It is not the isolation ADR-010 describes.
 */

const { parentPort, workerData, isMainThread } = require('worker_threads');

if (isMainThread || !parentPort) {
  throw new Error('engine-thread.js is a worker entry; start it with runFullEngineOffThread()');
}

const { runFullEngine } = require('./cli-engine-runner.js');
const { captureWorkerError } = require('./worker-capture');

/**
 * Post a message; if a value in it is not structured-cloneable, convert the
 * whole message explicitly through JSON (the form every consumer stores it in
 * anyway) instead of losing the module or the result.
 */
function post(message) {
  try {
    parentPort.postMessage(message);
  } catch (err) {
    if (!err || err.name !== 'DataCloneError') throw err;
    parentPort.postMessage(JSON.parse(JSON.stringify(message)));
  }
}

async function main() {
  post({ type: 'ready' });
  try {
    const result = await runFullEngine({
      ...workerData,
      onModuleStart: (name) => post({ type: 'progress', name }),
      onModuleEnd: (envelope) => post({ type: 'module', envelope }),
    });
    post({ type: 'done', result });
  } catch (err) {
    captureWorkerError(err, 'engine-thread');
    post({ type: 'error', name: (err && err.name) || 'Error', message: (err && err.message) || String(err) });
  }
}

main();
