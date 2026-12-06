'use strict';
/**
 * Runs one suite under mutation as the leader of its own process group
 * (started by suite-sandbox.js runContained, never by hand). Two things only a
 * live leader can do:
 *   - end the group when the scanner dies in ANY way, SIGKILL included: the IPC
 *     channel closes, and there is no poll and no pid to guess;
 *   - end the stragglers of a finished suite while it still holds the group id,
 *     so the kill cannot reach a process that reused it.
 * Limits: a process that starts its own session (setsid, `detached: true`) has
 * left the group, and on Windows `taskkill /T` follows only a live parent chain.
 */

const { spawn, spawnSync } = require('child_process');

function endGroup() {
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(process.pid), '/T', '/F'], { stdio: 'ignore' });
  else process.kill(-process.pid, 'SIGKILL');
}

function report(result) {
  if (process.connected) process.send(result, endGroup);
  else endGroup();
}

process.on('disconnect', endGroup);
process.once('message', ({ command, cwd, env }) => {
  const suite = spawn(command, { cwd, env, shell: true, stdio: ['ignore', 'inherit', 'inherit'] });
  suite.on('error', (err) => report({ code: 1, signal: null, spawnError: err.code || 'ESPAWN' }));
  suite.on('exit', (code, signal) => report({ code, signal, spawnError: null }));
});
