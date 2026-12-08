'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

const {
  auditDistributionCopyTruth,
  auditDistributionManifests,
  auditLegalDirectory,
} = require('../src/core/distribution-truth-audit');

const REPO = path.resolve(__dirname, '..');
const readRepo = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8');

describe('GT-D.2 auditDistributionCopyTruth', () => {
  it('blocks false open-source, FOSS, and MIT claims on proprietary distribution copy', () => {
    const cases = [
      ['open-source-1', 'GateTest is open source and free forever.', 'false-open-source-claim'],
      ['open-source-2', 'An open-source quality gate for teams.', 'false-open-source-claim'],
      ['foss', 'GateTest CLI is free and open source (FOSS).', 'false-open-source-claim'],
      ['mit-1', 'GateTest CLI is MIT licensed.', 'false-mit-claim'],
      ['mit-2', 'Released under the MIT license.', 'false-mit-claim'],
      ['apache', 'License: Apache-2.0', 'conflicting-license-claim'],
      ['gpl-core', 'License: GPL-2.0-or-later', 'conflicting-license-claim'],
    ];
    for (const [label, content, expectedRule] of cases) {
      const res = auditDistributionCopyTruth([{ path: `${label}.md`, content }]);
      assert.equal(res.status, 'BLOCKED', label);
      assert.equal(res.checkedCount, 1, label);
      assert.ok(res.violations.some((v) => v.rule === expectedRule), `${label}: ${JSON.stringify(res.violations)}`);
    }
  });

  it('catches mixed lines that negate once and still claim open-source or MIT later', () => {
    const res = auditDistributionCopyTruth([{
      path: 'mixed.md',
      content: 'GateTest is not open source, wait actually it is open source.\nProprietary, not MIT, released as MIT-licensed.',
    }]);
    assert.equal(res.status, 'BLOCKED');
    assert.deepEqual(res.violations.map((v) => v.rule), ['false-open-source-claim', 'false-mit-claim']);
  });

  it('stays quiet on legitimate negations, third-party MIT deps, and thin GPL WP connector', () => {
    const docs = [
      {
        path: 'README.md',
        content: [
          'GateTest is proprietary software, not open source and not MIT.',
          'The engine is proprietary, not open-source and never FOSS.',
          'GateTest bundles third-party MIT-licensed dependencies such as acorn.',
          'Benchmarked on external open-source repositories.',
          'The thin WordPress connector plugin is licensed under GPL-2.0-or-later.',
          'Set ANTHROPIC_API_KEY for local AI fixes or install in Claude Code.',
        ].join('\n'),
      },
      {
        path: 'wp-plugin/readme.txt',
        allowGplConnector: true,
        content: '=== GateTest Health Check ===\nLicense: GPLv2 or later\nPowered by gatetest.io.\n',
      },
    ];
    const res = auditDistributionCopyTruth(docs);
    assert.equal(res.status, 'PASSED', JSON.stringify(res.violations));
    assert.equal(res.checkedCount, 2);
    assert.deepEqual(res.violations, []);
  });

  it('flags AI vendor leaks and retired internal brand leaks', () => {
    const res = auditDistributionCopyTruth([{
      path: 'listing.md',
      content: [
        'GateTest is powered by Anthropic Claude Sonnet 4.',
        'Deployed on crontech.ai and hetzner behind gluecron.vapron.ai.', // retired-ok: fixture testing retired-name detection
      ].join('\n'),
    }]);
    assert.equal(res.status, 'BLOCKED');
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.ok(rules.has('vendor-brand-leak'));
    assert.ok(rules.has('retired-brand-leak'));
  });

  it('enforces three-state honesty for empty or unreadable docs', () => {
    assert.deepEqual(auditDistributionCopyTruth([]), { status: 'NOT CHECKED', checkedCount: 0, violations: [] });
    assert.deepEqual(auditDistributionCopyTruth(null), { status: 'NOT CHECKED', checkedCount: 0, violations: [] });

    const partial = auditDistributionCopyTruth([
      { path: 'clean.md', content: 'Proprietary software. All rights reserved.' },
      { path: 'missing.md', content: null },
    ]);
    assert.equal(partial.status, 'NOT CHECKED');
    assert.equal(partial.checkedCount, 1);

    const blockedWithUnreadable = auditDistributionCopyTruth([
      { path: 'bad.md', content: 'GateTest is MIT licensed.' },
      { path: 'missing.md', content: '' },
    ]);
    assert.equal(blockedWithUnreadable.status, 'BLOCKED');
    assert.equal(blockedWithUnreadable.checkedCount, 1);
  });
});

describe('GT-D.2 auditDistributionManifests', () => {
  const validPkg = (overrides = {}) => JSON.stringify({
    name: '@gatetest/cli',
    version: '1.64.1',
    license: 'SEE LICENSE IN LICENSE',
    description: 'GateTest proprietary quality gate CLI.',
    homepage: 'https://gatetest.io',
    repository: { type: 'git', url: 'git+https://github.com/crclabs-hq/gatetest.git' },
    ...overrides,
  });

  it('passes valid proprietary manifests and thin GPL WordPress connector with explicit flag', () => {
    const res = auditDistributionManifests([
      { path: 'package.json', content: validPkg() },
      { path: 'vscode-extension/package.json', content: validPkg({ name: 'gatetest', license: 'UNLICENSED', repository: { type: 'git', url: 'https://github.com/crclabs-hq/GateTest' } }) },
      { path: 'server.json', content: validPkg({ name: 'ai.gatetest.www/gatetest', license: 'Proprietary', repository: { source: 'github', url: 'https://github.com/crclabs-hq/GateTest' } }) },
      { path: 'wp-plugin/package.json', allowGplConnector: true, content: validPkg({ name: 'gatetest-wp-connector', license: 'GPL-2.0-or-later' }) },
      { path: 'action.yml', content: "name: 'GateTest Quality Gate'\ndescription: '125-module quality gate'\nauthor: 'GateTest (gatetest.io)'\n" },
    ]);
    assert.equal(res.status, 'PASSED', JSON.stringify(res.violations));
    assert.equal(res.checkedCount, 5);
    assert.deepEqual(res.violations, []);
  });

  it('blocks open-source, missing, or unflagged GPL license fields', () => {
    for (const lic of ['MIT', 'Apache-2.0', 'ISC', 'GPL-2.0-or-later', 'Proprietary', '']) {
      const res = auditDistributionManifests([{ path: 'package.json', content: validPkg({ license: lic }) }]);
      assert.equal(res.status, 'BLOCKED', `license=${lic}`);
      assert.ok(res.violations.some((v) => v.rule === 'invalid-proprietary-license' || v.rule === 'missing-license'));
    }
    const badServer = auditDistributionManifests([{ path: 'server.json', content: validPkg({ license: 'MIT' }) }]);
    assert.equal(badServer.status, 'BLOCKED');
  });

  it('blocks invalid versions, inconsistent homepage/repository, and deceptive action.yml metadata', () => {
    const badVer = auditDistributionManifests([{ path: 'package.json', content: validPkg({ version: 'latest' }) }]);
    assert.equal(badVer.status, 'BLOCKED');
    assert.ok(badVer.violations.some((v) => v.rule === 'invalid-version'));

    const badMeta = auditDistributionManifests([
      { path: 'package.json', content: validPkg({ homepage: 'http://gatetest.io', repository: { url: 'https://github.com/other/repo' } }) },
    ]);
    assert.equal(badMeta.status, 'BLOCKED');
    const rules = new Set(badMeta.violations.map((v) => v.rule));
    assert.ok(rules.has('inconsistent-homepage'));
    assert.ok(rules.has('inconsistent-repository'));

    const badAction = auditDistributionManifests([{
      path: 'action.yml',
      content: "name: 'GateTest Action'\ndescription: 'Free and open source MIT scanner'\nlicense: 'MIT'\n",
    }]);
    assert.equal(badAction.status, 'BLOCKED');
    assert.ok(badAction.violations.some((v) => v.rule === 'false-open-source-claim'));
    assert.ok(badAction.violations.some((v) => v.rule === 'invalid-proprietary-license'));
  });

  it('returns NOT CHECKED for empty or malformed manifests', () => {
    assert.deepEqual(auditDistributionManifests([]), { status: 'NOT CHECKED', checkedCount: 0, violations: [] });
    const badJson = auditDistributionManifests([
      { path: 'package.json', content: validPkg() },
      { path: 'broken.json', content: '{ not valid json' },
    ]);
    assert.equal(badJson.status, 'NOT CHECKED');
    assert.equal(badJson.checkedCount, 1);
  });

  it('real-repo smoke check: audits real GateTest manifests and README honestly', () => {
    const copyRes = auditDistributionCopyTruth([
      { path: 'README.md', content: readRepo('README.md') },
      { path: 'wp-plugin/readme.txt', content: readRepo('wp-plugin/readme.txt'), allowGplConnector: true },
    ]);
    assert.equal(copyRes.status, 'PASSED', JSON.stringify(copyRes.violations));
    assert.equal(copyRes.checkedCount, 2);

    const manifestRes = auditDistributionManifests([
      { path: 'package.json', content: readRepo('package.json') },
      { path: 'vscode-extension/package.json', content: readRepo('vscode-extension/package.json') },
      { path: 'arena-scaffold/package.json', content: readRepo('arena-scaffold/package.json') },
      { path: 'server.json', content: readRepo('server.json') },
      { path: 'action.yml', content: readRepo('action.yml') },
    ]);
    assert.equal(manifestRes.status, 'PASSED', JSON.stringify(manifestRes.violations));
    assert.equal(manifestRes.checkedCount, 5);
  });
});

describe('GT-D.2 auditLegalDirectory (website/app/legal/** guard)', () => {
  it('audits real website/app/legal/** and support-facts.json with zero MIT/open-source claims', () => {
    const res = auditLegalDirectory(REPO);
    assert.equal(res.status, 'PASSED', JSON.stringify(res.violations));
    assert.ok(res.checkedCount >= 20, `expected >= 20 legal files checked, got ${res.checkedCount}`);
    assert.deepEqual(res.violations, []);
  });

  it('control pair: catches planted MIT/open-source claim in website/app/legal/ and passes proprietary wording', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-legal-audit-'));
    try {
      const refundsDir = path.join(tmpRoot, 'website', 'app', 'legal', 'refunds');
      fs.mkdirSync(refundsDir, { recursive: true });
      const filePath = path.join(refundsDir, 'refunds-content.ts');

      // Positive control: planted MIT + open-source claim must BLOCK
      fs.writeFileSync(
        filePath,
        'export const BODY = [{ p: "The GateTest CLI tool is free and open source under the MIT License." }];\n',
        'utf8',
      );
      const planted = auditLegalDirectory(tmpRoot);
      assert.equal(planted.status, 'BLOCKED', JSON.stringify(planted));
      assert.equal(planted.checkedCount, 1);
      const plantedRules = new Set(planted.violations.map((v) => v.rule));
      assert.ok(plantedRules.has('false-open-source-claim'), JSON.stringify(planted.violations));
      assert.ok(plantedRules.has('false-mit-claim'), JSON.stringify(planted.violations));

      // Negative control: truthful proprietary wording + third-party OS disclosure must PASS
      fs.writeFileSync(
        filePath,
        [
          'export const BODY = [',
          '  { p: "The GateTest CLI tool is free to run locally under our proprietary license (it is not open source)." },',
          '  { p: "**Open source.** The Service includes open-source components licensed under their own terms." },',
          '];',
          '',
        ].join('\n'),
        'utf8',
      );
      const clean = auditLegalDirectory(tmpRoot);
      assert.equal(clean.status, 'PASSED', JSON.stringify(clean.violations));
      assert.equal(clean.checkedCount, 1);
      assert.deepEqual(clean.violations, []);
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('returns NOT CHECKED when the legal directory is missing', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-legal-missing-'));
    try {
      assert.deepEqual(auditLegalDirectory(tmpRoot), { status: 'NOT CHECKED', checkedCount: 0, violations: [] });
      assert.deepEqual(auditLegalDirectory(''), { status: 'NOT CHECKED', checkedCount: 0, violations: [] });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('walks nested code files only, skips node_modules/.next/non-code, and honours includeSupportFacts/legalRelDir', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-legal-walk-'));
    const put = (rel, body) => { fs.mkdirSync(path.dirname(path.join(tmpRoot, rel)), { recursive: true }); fs.writeFileSync(path.join(tmpRoot, rel), body, 'utf8'); };
    try {
      put('website/app/legal/terms/page.tsx', 'export const t = "Proprietary commercial license.";\n');
      put('website/app/legal/privacy/helper.mjs', 'export const n = "GateTest is not open-source software.";\n');
      put('website/app/legal/notes.md', 'Ignored markdown under the MIT License, open-source.\n');
      put('website/app/legal/node_modules/pkg/index.js', 'export const bad = "MIT License";\n');
      put('website/app/legal/.next/chunk.js', 'export const bad = "open-source";\n');
      put('website/app/data/support-facts.json', JSON.stringify({ license: 'Proprietary commercial software' }));
      assert.deepEqual(auditLegalDirectory(tmpRoot), { status: 'PASSED', checkedCount: 3, violations: [] });

      put('website/app/legal/license/page.tsx', 'export const title = "License";\nexport const body = "Released under the MIT License.";\n');
      put('website/app/data/support-facts.json', JSON.stringify({ summary: 'GateTest is an open-source platform.' }));
      const withFacts = auditLegalDirectory(tmpRoot);
      assert.equal(withFacts.status, 'BLOCKED');
      assert.deepEqual(withFacts.violations.map((v) => [v.path, v.line, v.rule]), [
        ['website/app/legal/license/page.tsx', 2, 'false-mit-claim'],
        ['website/app/data/support-facts.json', 1, 'false-open-source-claim'],
      ]);
      assert.deepEqual(auditLegalDirectory(tmpRoot, { includeSupportFacts: false }).violations.map((v) => v.path), ['website/app/legal/license/page.tsx']);
      put('custom-legal/terms.ts', 'export const terms = "Proprietary commercial software.";\n');
      assert.deepEqual(auditLegalDirectory(tmpRoot, { legalRelDir: 'custom-legal', includeSupportFacts: false }), { status: 'PASSED', checkedCount: 1, violations: [] });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });

  it('control pair: an unreadable (EACCES) legal subdirectory fails closed as NOT CHECKED instead of throwing or passing', (t) => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-legal-eacces-'));
    try {
      fs.mkdirSync(path.join(tmpRoot, 'website', 'app', 'legal', 'locked'), { recursive: true });
      fs.writeFileSync(path.join(tmpRoot, 'website', 'app', 'legal', 'page.tsx'), 'export const t = "Proprietary license.";\n', 'utf8');
      assert.deepEqual(auditLegalDirectory(tmpRoot, { includeSupportFacts: false }), { status: 'PASSED', checkedCount: 1, violations: [] });
      const realReaddir = fs.readdirSync;
      t.mock.method(fs, 'readdirSync', (dir, opts) => {
        if (path.basename(String(dir)) === 'locked') throw Object.assign(new Error(`EACCES: permission denied, scandir '${dir}'`), { code: 'EACCES' });
        return realReaddir.call(fs, dir, opts);
      });
      assert.deepEqual(auditLegalDirectory(tmpRoot, { includeSupportFacts: false }), { status: 'NOT CHECKED', checkedCount: 1, violations: [] });
    } finally {
      fs.rmSync(tmpRoot, { recursive: true, force: true });
    }
  });
});
