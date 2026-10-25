'use strict';
/**
 * A test's scratch directory, removed when the test process ends — on a
 * failed assertion and an uncaught throw as much as on a green run (one
 * definition, Doctrine #4).
 *
 * Why it exists: measured 2026-10-25, one full `node scripts/run-tests.js`
 * left 307 entries in a fresh TMPDIR (36 test files made a dir per case and
 * never removed it, or removed it only on the happy path); ~55,000 had piled
 * up in /tmp across runs and once filled the disk. scripts/run-tests.js now
 * gives every file its own TMPDIR and FAILS a file that leaves anything in
 * it, so a new leak is caught on the run that introduces it.
 *
 * Usage:
 *   const { makeTempDir } = require('./helpers/tmp-dir');
 *   const dir = makeTempDir('gt-thing-');          // same as mkdtemp(os.tmpdir()/prefix)
 *   const file = path.join(makeTempDir('gt-x-'), 'out.json'); // a temp FILE: put it in a dir
 *
 * The removal runs on the process 'exit' event (synchronous rmSync), which
 * every test file's process reaches once its tests are done, whatever they
 * did. A test that wants the dir gone sooner (a big fixture in a loop) calls
 * removeTempDir(dir) itself — after() / t.after() / a finally. A CLI the
 * test spawns gets `env: { ...process.env, ...tempDirEnv(makeTempDir('x-')) }`
 * so its own temp files land in a dir the test owns.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const made = new Set();
let hooked = false;

function removeTempDir(dir) {
  made.delete(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch { /* error-ok — a handle still open on Windows; the runner sweeps the file's TMPDIR after it */ }
}

function sweep() {
  for (const dir of [...made]) removeTempDir(dir);
}

/** mkdtemp under os.tmpdir(), registered for removal when the process ends. */
function makeTempDir(prefix = 'gt-') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  made.add(dir);
  if (!hooked) {
    hooked = true;
    process.once('exit', sweep);
  }
  return dir;
}

/**
 * The env that points a spawned process's os.tmpdir() at `dir` (every
 * platform's spelling), so what a CLI under test writes to its temp dir is
 * removed with the test's own.
 */
function tempDirEnv(dir) {
  return { TMPDIR: dir, TMP: dir, TEMP: dir };
}

module.exports = { makeTempDir, removeTempDir, tempDirEnv };
