'use strict';

/**
 * The per-owner declarations of what is LIVE in the control console (ADR-015
 * A05 actions, A06 jobs). One JSON file per owning package in
 * tests/fixtures/control-live/: a package that turns a declared action or a job
 * kind live adds its own file and edits no shared one, so parallel packages
 * never conflict. File shape:
 *   { "owner": "keys (A15)", "actions": [{ "name": "key.issue", "test": "tests/x.test.js" }],
 *     "jobs": [{ "kind": "estate.sweep", "test": "tests/y.test.js" }] }
 * `test` is a repo-relative test file that must exist and name the entry.
 */

const fs = require('node:fs');
const path = require('node:path');

const DIR = path.join(__dirname, '..', 'fixtures', 'control-live');

function declarations() {
  const out = { actions: [], jobs: [] };
  for (const f of fs.readdirSync(DIR).filter((x) => x.endsWith('.json')).sort()) {
    const d = JSON.parse(fs.readFileSync(path.join(DIR, f), 'utf8'));
    for (const a of d.actions || []) out.actions.push({ ...a, file: f });
    for (const j of d.jobs || []) out.jobs.push({ ...j, file: f });
  }
  return out;
}

module.exports = { declarations, DIR };
