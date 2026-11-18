'use strict';

/**
 * The loop stays free: event-loop lag during the off-thread run is a fraction of the lag of the
 * same input in-process (a ratio, never a wall clock), and the in-process run proves the fixture
 * blocks at all (positive control). Split out of tests/engine-off-thread.test.js because the
 * in-process baseline runs the real engine for about 14 s, which the fast suite's 60 s per-file
 * timeout cannot absorb on a loaded machine. Run by heavy-nightly (the tests/heavy glob).
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');

const runner = require(path.resolve(__dirname, '..', '..', 'website', 'app', 'lib', 'cli-engine-runner.js'));
const { makeTempDir } = require('../helpers/tmp-dir');

const { runFullEngine, runFullEngineOffThread } = runner;

/**
 * A file set the engine takes seconds on: this repository's own engine sources
 * (real code, not synthetic repetition, which the engine skips through quickly).
 */
function sourceFiles(limit) {
  const root = path.resolve(__dirname, '..', '..');
  const out = [{ path: 'package.json', content: '{"name":"big","version":"1.0.0"}\n' }];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(path.join(root, dir), { withFileTypes: true }).sort((x, y) => x.name.localeCompare(y.name))) {
      if (out.length > limit) return;
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) walk(rel);
      else if (entry.name.endsWith('.js')) out.push({ path: rel, content: fs.readFileSync(path.join(root, rel), 'utf8') });
    }
  };
  walk('src');
  return out;
}

/** Longest gap (ms) between 10 ms timer ticks on the main thread while `work()` runs. */
async function lagDuring(work) {
  let max = 0;
  let last = performance.now();
  const timer = setInterval(() => {
    const now = performance.now();
    max = Math.max(max, now - last - 10);
    last = now;
  }, 10);
  try {
    await work();
    // A loop held until the very end records its gap only when the next timer fires.
    await new Promise((resolve) => setTimeout(resolve, 60));
  } finally {
    clearInterval(timer);
  }
  return max;
}

describe('the web process keeps its loop', () => {
  it('event-loop lag during the run is a fraction of the in-process lag (ratio, not a clock)', { timeout: 120000 }, async () => {
    const files = sourceFiles(300);
    const run = (fn) => fn({ fileContents: files, suite: 'quick', workspaceParent: makeTempDir('gt-offthread-lag-') });
    const inProcLag = await lagDuring(() => run(runFullEngine));
    const offLag = await lagDuring(() => run(runFullEngineOffThread));
    // Positive control: this input really does hold the loop in-process. Without it the test below says nothing.
    assert.ok(inProcLag >= 100, `control: the fixture must block the loop in-process (saw ${inProcLag.toFixed(0)} ms)`);
    assert.ok(offLag * 4 < inProcLag, `off-thread lag ${offLag.toFixed(0)} ms must be under a quarter of in-process lag ${inProcLag.toFixed(0)} ms`);
  });
});
