'use strict';

/**
 * A heavy test no gate runs rots silently.
 *
 * tests/heavy/admin-signed-in-smoke.test.js failed on main for a day after
 * GT-3.4 PR-b (c9614c96) made sign-in answer 503 without a database. Nothing
 * noticed: no workflow in .gluecron/workflows/ ran that file, only the local
 * sweep did. Every tests/heavy/*.test.js must be named by, or covered by the
 * `tests/heavy/*.test.js` glob in, a RUN line (comments do not count) of at
 * least one Gluecron workflow. heavy-nightly.yml runs the glob, so a new file
 * is covered the day it lands; this test is what notices if that goes away.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const HEAVY = path.join(ROOT, 'tests', 'heavy');
const WORKFLOWS = path.join(ROOT, '.gluecron', 'workflows');
const GLOB = 'tests/heavy/*.test.js';

/** The workflow text without its comment lines and trailing ` # ...` comments. */
function withoutComments(text) {
  return text.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).map((l) => l.replace(/\s#.*$/, '')).join('\n');
}

/** Heavy files (base names) that no workflow text runs, by name or by the glob. */
function unrunHeavyFiles(heavyFiles, workflowTexts) {
  const runs = workflowTexts.map(withoutComments);
  if (runs.some((t) => t.includes(GLOB))) return [];
  return heavyFiles.filter((f) => !runs.some((t) => t.includes(`tests/heavy/${f}`)));
}

const heavyFiles = fs.readdirSync(HEAVY).filter((f) => f.endsWith('.test.js')).sort();
const workflowTexts = fs.readdirSync(WORKFLOWS).filter((f) => f.endsWith('.yml'))
  .map((f) => fs.readFileSync(path.join(WORKFLOWS, f), 'utf8'));

describe('every heavy test is run by some Gluecron workflow', () => {
  it('there are heavy files and workflows to check (positive control for the walk)', () => {
    assert.ok(heavyFiles.length > 40, `found ${heavyFiles.length} heavy files`);
    assert.ok(heavyFiles.includes('admin-signed-in-smoke.test.js'));
    assert.ok(workflowTexts.length > 5);
  });

  it('no heavy file is left to the local sweep alone', () => {
    assert.deepEqual(unrunHeavyFiles(heavyFiles, workflowTexts), []);
  });

  it('control: a heavy file no workflow names IS reported (named lists, no glob)', () => {
    const named = ['    run: node scripts/run-tests.js tests/heavy/package-smoke.test.js'];
    const got = unrunHeavyFiles(['package-smoke.test.js', 'zz-planted-heavy.test.js'], named);
    assert.deepEqual(got, ['zz-planted-heavy.test.js']);
  });

  it('control: the glob in a comment does not count, in a run line it does', () => {
    const commented = [`# runs ${GLOB}\n      - name: x # also ${GLOB}\n        run: echo hi`];
    assert.deepEqual(unrunHeavyFiles(['zz-planted-heavy.test.js'], commented), ['zz-planted-heavy.test.js']);
    const live = [`        run: node scripts/run-tests.js ${GLOB}`];
    assert.deepEqual(unrunHeavyFiles(['zz-planted-heavy.test.js'], live), []);
  });

  it('the catch-all workflow exists, is scheduled, and can be dispatched', () => {
    const nightly = fs.readFileSync(path.join(WORKFLOWS, 'heavy-nightly.yml'), 'utf8');
    assert.match(nightly, /^\s*- cron: /m);
    assert.match(nightly, /^\s*workflow_dispatch:/m);
    assert.match(withoutComments(nightly), /GATETEST_REQUIRE_PG=1/);
    assert.match(withoutComments(nightly), /tests\/heavy\/\*\.test\.js/);
  });
});
