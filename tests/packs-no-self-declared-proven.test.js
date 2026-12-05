'use strict';

/**
 * Regression guard for AGENTS.md §4.2 (Doctrine 16) and WordPress audit pack packaging:
 *  1. No pack manifest (`packs/<id>/pack.json`) may self-declare `"standing": "proven"`
 *     or `"defaultVerdict": "BLOCKED"`. Blocking standing comes exclusively from
 *     `website/app/data/rule-standing.json` via `src/core/rule-standing-gate.js`.
 *  2. `package.json` `files` ships both WordPress audit packs (`packs/wordpress-agency/`
 *     and `packs/wordpress-plugin-cert/`) alongside `packs/_sdk/`, while keeping
 *     `website/` strictly out of the published npm tarball.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const REPO_ROOT = path.resolve(__dirname, '..');
const PACKS_DIR = path.join(REPO_ROOT, 'packs');
const PKG_PATH = path.join(REPO_ROOT, 'package.json');

function findSelfDeclaredProvenViolations(manifests) {
  const violations = [];
  for (const { packId, manifest } of manifests) {
    const rules = Array.isArray(manifest && manifest.rules) ? manifest.rules : [];
    for (const rule of rules) {
      if (!rule || typeof rule !== 'object') continue;
      if (String(rule.standing || '').toLowerCase() === 'proven') {
        violations.push(`${packId}/${rule.id}: self-declares standing="${rule.standing}" (violates AGENTS.md §4.2 Doctrine 16)`);
      }
      if (String(rule.defaultVerdict || '').toUpperCase() === 'BLOCKED') {
        violations.push(`${packId}/${rule.id}: self-declares defaultVerdict="BLOCKED" (requires measured ledger standing, not pack.json)`);
      }
    }
  }
  return violations;
}

function findPackageFilesViolations(files) {
  const list = Array.isArray(files) ? files : [];
  const violations = [];
  for (const req of ['packs/_sdk/', 'packs/wordpress-agency/', 'packs/wordpress-plugin-cert/']) {
    if (!list.includes(req)) violations.push(`package.json files missing required entry "${req}"`);
  }
  for (const entry of list) {
    if (/^\.?\/?website(?:\/|$)/i.test(String(entry))) {
      violations.push(`package.json files must not include website/ (found "${entry}")`);
    }
  }
  return violations;
}

function loadRepoPackManifests() {
  const dirs = fs.readdirSync(PACKS_DIR, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('_') && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort();
  return dirs.map((packId) => {
    const manifestPath = path.join(PACKS_DIR, packId, 'pack.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    return { packId, manifest };
  });
}

describe('AGENTS.md §4.2 Doctrine 16: packs never self-declare proven standing', () => {
  it('zero packs/*/pack.json manifests declare standing="proven" or defaultVerdict="BLOCKED"', () => {
    const manifests = loadRepoPackManifests();
    assert.ok(manifests.length >= 12, `expected at least 12 packs, found ${manifests.length}`);
    const totalRules = manifests.reduce((n, m) => n + (Array.isArray(m.manifest.rules) ? m.manifest.rules.length : 0), 0);
    assert.ok(totalRules >= 65, `expected at least 65 rules across packs, found ${totalRules}`);
    assert.deepEqual(findSelfDeclaredProvenViolations(manifests), []);
  });

  it('control pair: synthetic manifest with standing="proven" is caught while advisory manifest passes', () => {
    const badManifest = {
      packId: 'synthetic-bad-pack',
      manifest: {
        id: 'synthetic-bad-pack',
        rules: [
          { id: 'self-proven-rule', defaultVerdict: 'ADVISORY', standing: 'proven' },
          { id: 'self-blocked-rule', defaultVerdict: 'BLOCKED', standing: 'advisory' },
        ],
      },
    };
    const badViolations = findSelfDeclaredProvenViolations([badManifest]);
    assert.equal(badViolations.length, 2);
    assert.match(badViolations[0], /self-proven-rule: self-declares standing="proven"/);
    assert.match(badViolations[1], /self-blocked-rule: self-declares defaultVerdict="BLOCKED"/);

    const cleanManifest = {
      packId: 'synthetic-clean-pack',
      manifest: {
        id: 'synthetic-clean-pack',
        rules: [
          { id: 'honest-advisory-rule', defaultVerdict: 'ADVISORY', standing: 'advisory' },
        ],
      },
    };
    assert.deepEqual(findSelfDeclaredProvenViolations([cleanManifest]), []);
  });
});

describe('package.json files: WordPress audit packs shipped, website/ excluded', () => {
  it('includes packs/wordpress-plugin-cert/ and packs/wordpress-agency/ and excludes website/', () => {
    const pkg = JSON.parse(fs.readFileSync(PKG_PATH, 'utf8'));
    assert.deepEqual(findPackageFilesViolations(pkg.files), []);
  });

  it('control pair: missing WordPress pack or leaked website/ entry is caught', () => {
    const missingWp = findPackageFilesViolations(['bin/', 'src/', 'lib/', 'packs/_sdk/']);
    assert.equal(missingWp.length, 2);
    assert.match(missingWp[0], /packs\/wordpress-agency\//);
    assert.match(missingWp[1], /packs\/wordpress-plugin-cert\//);

    const leakedWebsite = findPackageFilesViolations([
      'packs/_sdk/', 'packs/wordpress-agency/', 'packs/wordpress-plugin-cert/', 'website/',
    ]);
    assert.equal(leakedWebsite.length, 1);
    assert.match(leakedWebsite[0], /must not include website\//);
  });
});
