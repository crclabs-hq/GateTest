'use strict';

/**
 * Issue #30900 (GT-D.2): Link GateTest's Organization JSON-LD to the Kovarn
 * parentOrganization graph (`https://kovarn.dev/#organization`) and keep the
 * Organization description module count synced to TOTAL_MODULES.
 *
 * Run: node --test tests/seo-organization-parent.test.js
 */

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { loadTsTree } = require('./helpers/load-ts-tree');
const { BUILT_IN_MODULES } = require('../src/core/registry');

const REPO = path.resolve(__dirname, '..');
const EXPECTED_PARENT_ORG = Object.freeze({
  '@type': 'Organization',
  '@id': 'https://kovarn.dev/#organization',
  name: 'Kovarn',
  url: 'https://kovarn.dev/',
});

function assertKovarnParentOrganization(org) {
  assert.ok(org && typeof org === 'object', 'Organization JSON-LD must be an object');
  assert.equal(org['@context'], 'https://schema.org');
  assert.equal(org['@type'], 'Organization');
  assert.ok(
    org.parentOrganization && typeof org.parentOrganization === 'object',
    'Organization JSON-LD must include parentOrganization',
  );
  assert.deepEqual(org.parentOrganization, EXPECTED_PARENT_ORG);
}

describe('Organization JSON-LD Kovarn parentOrganization (#30900)', () => {
  const { organizationSchema, jsonLd } = loadTsTree('app/lib/seo/schema.ts');
  const liveCount = Object.keys(BUILT_IN_MODULES).length;

  it('positive control: organizationSchema() emits the exact Kovarn parentOrganization object', () => {
    const org = organizationSchema();
    assertKovarnParentOrganization(org);

    const serialized = jsonLd(org);
    const parsed = JSON.parse(serialized);
    assertKovarnParentOrganization(parsed);
  });

  it('keeps Organization description module count dynamically consistent with the registry', () => {
    const org = organizationSchema();
    assert.ok(
      org.description.includes(`${liveCount} modules`),
      `expected Organization description to include "${liveCount} modules", got: ${org.description}`,
    );

    const schemaSrc = fs.readFileSync(path.join(REPO, 'website/app/lib/seo/schema.ts'), 'utf8');
    assert.match(schemaSrc, /import\s*\{\s*TOTAL_MODULES\s*\}\s*from\s*["']\.\.\/module-count["']/);
    assert.match(schemaSrc, /\$\{TOTAL_MODULES\}\s+modules/);
  });

  it('layout.tsx renders organizationSchema() inside an application/ld+json script tag', () => {
    const layoutSrc = fs.readFileSync(path.join(REPO, 'website/app/layout.tsx'), 'utf8');
    assert.match(
      layoutSrc,
      /<script[\s\S]*?type="application\/ld\+json"[\s\S]*?jsonLd\(organizationSchema\(\)\)[\s\S]*?\/>/,
    );
  });

  it('negative control: missing or tampered parentOrganization fails the assertion', () => {
    const valid = organizationSchema();

    const missing = { ...valid };
    delete missing.parentOrganization;
    assert.throws(() => assertKovarnParentOrganization(missing), /must include parentOrganization/);

    const badId = {
      ...valid,
      parentOrganization: { ...valid.parentOrganization, '@id': 'https://kovarn.dev/#wrong' },
    };
    assert.throws(() => assertKovarnParentOrganization(badId), assert.AssertionError);

    const badUrl = {
      ...valid,
      parentOrganization: { ...valid.parentOrganization, url: 'https://kovarn.dev' },
    };
    assert.throws(() => assertKovarnParentOrganization(badUrl), assert.AssertionError);

    const badType = {
      ...valid,
      parentOrganization: { ...valid.parentOrganization, '@type': 'WebSite' },
    };
    assert.throws(() => assertKovarnParentOrganization(badType), assert.AssertionError);

    const badName = {
      ...valid,
      parentOrganization: { ...valid.parentOrganization, name: 'OtherOrg' },
    };
    assert.throws(() => assertKovarnParentOrganization(badName), assert.AssertionError);
  });
});
