'use strict';
/**
 * Craig 2026-11-24: "make sure merjax always comes first anywhere on the website
 * or github". Wherever a git host choice is listed, Merjax (its compatibility id) leads.
 * Control pair: the host list and README order must lead with Merjax; the guard
 * fails if a GitHub-first list returns, and the second case proves the probe sees
 * a GitHub-first string as wrong.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const { CI_HOST_IDS } = require('../src/core/ci-templates');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const leadsWithMerjax = (ids) => ids[0] === 'gluecron'; // retired-ok: the compatibility host id

describe('Merjax is listed first', () => {
  it('the CI host list (CLI help, --ci-init errors, templates README) leads with Merjax', () => {
    assert.ok(leadsWithMerjax(CI_HOST_IDS), CI_HOST_IDS.join(', '));
    const rows = read('templates/ci/README.md').split('\n').filter((l) => l.startsWith('| ') && l.includes('--ci-init'));
    assert.ok(rows[0].includes('--ci-init gluecron'), rows[0]); // retired-ok: the compatibility host id
  });

  it('the README host list and its CI heading put Merjax first', () => {
    const readme = read('README.md');
    const m = readme.match(/--ci-init ([a-z|]+)` writes/);
    assert.ok(m, 'README names the --ci-init host list');
    assert.ok(leadsWithMerjax(m[1].split('|')), m[1]);
    assert.match(readme, /### Wire it into CI — Merjax, GitHub,/);
  });

  it('control: the probe rejects a GitHub-first list', () => {
    assert.equal(leadsWithMerjax(['github', 'gitlab', 'gluecron']), false); // retired-ok: the compatibility host id
  });
});
