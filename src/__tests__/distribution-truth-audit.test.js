'use strict';

const { describe, expect, test, afterEach } = require('bun:test');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  auditDistributionCopyTruth,
  auditDistributionManifests,
  auditLegalDirectory,
} = require('../core/distribution-truth-audit.js');

const tempDirs = [];

function makeTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-dist-truth-'));
  tempDirs.push(dir);
  return dir;
}

function writeFixture(root, relPath, content) {
  const full = path.join(root, relPath);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content, 'utf8');
  return full;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

describe('auditDistributionCopyTruth', () => {
  test('returns NOT CHECKED for invalid, empty, blank, or unreadable inputs', () => {
    expect(auditDistributionCopyTruth(null)).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });
    expect(auditDistributionCopyTruth([])).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });

    const mixed = auditDistributionCopyTruth([
      { path: 'README.md', content: 'GateTest is proprietary commercial software.' },
      { path: 'EMPTY.md', content: '   ' },
      { path: 'MISSING.md', content: 'Valid text', unreadable: true },
    ]);
    expect(mixed.status).toBe('NOT CHECKED');
    expect(mixed.checkedCount).toBe(1);
    expect(mixed.violations).toEqual([]);
  });

  test('passes truthful proprietary copy, negations, and third-party attributions', () => {
    const content = [
      'GateTest is proprietary commercial software. All rights reserved.',
      'GateTest is not open-source software and is never MIT licensed.',
      "GateTest isn't a free and open-source product.",
      'We acknowledge third-party open-source packages in THIRD_PARTY_NOTICES.md.',
      'Includes open-source dependencies licensed under their own terms.',
      'Fair use of an open-source license notice applies only to upstream notices.',
      'Third-party npm packages under MIT are listed separately.',
      'MIT-licensed dependencies are bundled at runtime.',
      'Submit your verification job using our deterministic engine.',
    ].join('\n');

    const result = auditDistributionCopyTruth([{ path: 'docs/overview.md', content }]);
    expect(result).toEqual({
      status: 'PASSED',
      checkedCount: 1,
      violations: [],
    });
  });

  test('flags false open-source and MIT claims with accurate CRLF line numbers and truncated snippets', () => {
    const longLine = `${'A'.repeat(130)} GateTest is open-source software for teams.`;
    const content = [
      'Proprietary product overview.',
      longLine,
      'Download our free and open source CLI.',
      'Released under the MIT License.',
      'This tool is mit-licensed.',
      'Built as a FOSS utility.',
    ].join('\r\n');

    const result = auditDistributionCopyTruth([{ path: 'README.md', content }]);
    expect(result.status).toBe('BLOCKED');
    expect(result.checkedCount).toBe(1);
    expect(result.violations.map((v) => [v.line, v.rule])).toEqual([
      [2, 'false-open-source-claim'],
      [3, 'false-open-source-claim'],
      [4, 'false-mit-claim'],
      [5, 'false-mit-claim'],
      [6, 'false-open-source-claim'],
    ]);
    expect(result.violations[0].path).toBe('README.md');
    expect(result.violations[0].snippet.length).toBe(140);
  });

  test('flags conflicting permissive and GPL license claims while allowing thin WordPress connector contexts', () => {
    const blocked = auditDistributionCopyTruth([
      {
        path: 'website/legal.tsx',
        content: [
          'Licensed under the Apache-2.0 license.',
          'license: "BSD-3-Clause"',
          'https://img.shields.io/badge/license-ISC-blue',
          'Licensed under GPL-3.0-or-later.',
        ].join('\n'),
      },
    ]);

    expect(blocked.status).toBe('BLOCKED');
    expect(blocked.violations).toHaveLength(4);
    expect(blocked.violations.every((v) => v.rule === 'conflicting-license-claim')).toBe(true);

    const allowedByFlag = auditDistributionCopyTruth([
      {
        path: 'connectors/wp/readme.txt',
        content: 'Licensed under GPL-2.0-or-later.',
        allowGplConnector: true,
      },
    ]);
    expect(allowedByFlag.status).toBe('PASSED');
    expect(allowedByFlag.violations).toEqual([]);

    const allowedByContext = auditDistributionCopyTruth([
      {
        path: 'website/legal.tsx',
        content: 'The thin WordPress connector is licensed under GPL-2.0-or-later.',
      },
    ]);
    expect(allowedByContext.status).toBe('PASSED');
    expect(allowedByContext.violations).toEqual([]);
  });

  test('flags vendor brand leaks and retired internal brands or hosts', () => {
    const content = [
      'Powered by Anthropic Claude for code review.',
      'Engine uses gpt-4o for classification.',
      'Built on Gemini models.',
      'Legacy portal at https://gatecode.dev/login.',
      'Previously deployed on Hetzner bare metal.',
      'Old host 149.28.119.158 is decommissioned.',
      'Migrated from crontech.ai and gluecron.vapron.ai.',
      'Archived mirror at https://github.com/ccantynz-alt/vapron.',
    ].join('\n');

    const result = auditDistributionCopyTruth([{ path: 'docs/faq.md', content }]);
    expect(result.status).toBe('BLOCKED');
    expect(result.violations.map((v) => [v.line, v.rule])).toEqual([
      [1, 'vendor-brand-leak'],
      [2, 'vendor-brand-leak'],
      [3, 'vendor-brand-leak'],
      [4, 'retired-brand-leak'],
      [5, 'retired-brand-leak'],
      [6, 'retired-brand-leak'],
      [7, 'retired-brand-leak'],
      [8, 'retired-brand-leak'],
    ]);
  });

  test('prioritizes BLOCKED over NOT CHECKED when unreadable docs accompany violations', () => {
    const result = auditDistributionCopyTruth([
      { path: 'unreadable.md', content: null, unreadable: true },
      { path: 'bad.md', content: 'GateTest is open-source.' },
    ]);
    expect(result.status).toBe('BLOCKED');
    expect(result.checkedCount).toBe(1);
    expect(result.violations).toHaveLength(1);
  });
});

describe('auditDistributionManifests', () => {
  test('returns NOT CHECKED for empty, malformed, array, or unreadable manifests', () => {
    expect(auditDistributionManifests([])).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });

    const badEntries = auditDistributionManifests([
      { path: 'package.json', content: '{not-valid-json' },
      { path: 'array.json', content: '[]' },
      { path: 'action.yml', content: '# comment only\n  indented: ignored' },
      { path: 'unreadable.json', data: { license: 'UNLICENSED', version: '1.0.0' }, unreadable: true },
    ]);
    expect(badEntries).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });
  });

  test('passes valid JSON, server.json, thin WP connector, and YAML action manifests', () => {
    const result = auditDistributionManifests([
      {
        path: 'package.json',
        content: JSON.stringify({
          name: '@gatetest/cli',
          version: '1.4.2-rc.1+build.7',
          license: 'UNLICENSED',
          description: 'Proprietary verification CLI.',
          homepage: 'https://gatetest.io/cli',
          repository: 'git+https://github.com/crclabs-hq/gatetest.git',
        }),
      },
      {
        path: 'mcp/server.json',
        data: {
          version: '1.4.2',
          license: 'Proprietary',
          displayName: 'GateTest MCP Server',
          homepage: 'https://gatetest.io/mcp',
          repository: { type: 'git', url: 'https://github.com/crclabs-hq/gatetest/' },
        },
      },
      {
        path: 'packages/sdk/package.json',
        data: {
          version: '1.4.2',
          license: 'SEE LICENSE IN LICENSE',
        },
      },
      {
        path: 'connectors/wordpress/package.json',
        allowGplConnector: true,
        data: {
          version: '1.0.0',
          license: 'GPL-2.0-or-later',
        },
      },
      {
        path: '.github/actions/verify/action.yml',
        content: [
          '# GitHub Action manifest',
          'name: "GateTest \\"Verify\\" Action"',
          "description: 'Run proprietary ''GateTest'' checks in CI'",
          'author: "CRC Labs"',
          'license: UNLICENSED',
          'version: 1.4.2',
          'homepage: https://gatetest.io/actions',
          'repository: https://github.com/crclabs-hq/gatetest',
          'runs:',
          '  using: node20',
        ].join('\n'),
      },
    ]);

    expect(result).toEqual({
      status: 'PASSED',
      checkedCount: 5,
      violations: [],
    });
  });

  test('flags invalid or missing license, version, and copy-truth violations in JSON manifests', () => {
    const result = auditDistributionManifests([
      {
        path: 'package.json',
        data: {
          license: 'Proprietary',
          version: 'v1.0',
          description: 'Open-source tool powered by Anthropic Claude',
          displayName: 'GateTest on gatecode.dev',
        },
      },
      {
        path: 'packages/sub/package.json',
        data: {
          license: '',
          version: '',
        },
      },
      {
        path: 'packages/gpl/package.json',
        data: {
          license: 'GPL-2.0-or-later',
          version: '1.0.0',
        },
      },
    ]);

    expect(result.status).toBe('BLOCKED');
    expect(result.checkedCount).toBe(3);
    const rulesByPath = result.violations.map((v) => `${v.path}:${v.rule}`);
    expect(rulesByPath).toContain('package.json:invalid-proprietary-license');
    expect(rulesByPath).toContain('package.json:invalid-version');
    expect(rulesByPath).toContain('package.json:false-open-source-claim');
    expect(rulesByPath).toContain('package.json:vendor-brand-leak');
    expect(rulesByPath).toContain('package.json:retired-brand-leak');
    expect(rulesByPath).toContain('packages/sub/package.json:missing-license');
    expect(rulesByPath).toContain('packages/sub/package.json:missing-version');
    expect(rulesByPath).toContain('packages/gpl/package.json:invalid-proprietary-license');
  });

  test('validates action YAML required fields, optional license/version, and author copy', () => {
    const result = auditDistributionManifests([
      {
        path: 'action.yaml',
        content: [
          'author: "Powered by OpenAI"',
          'license: MIT',
          'version: not-semver',
        ].join('\n'),
      },
    ]);

    expect(result.status).toBe('BLOCKED');
    expect(result.checkedCount).toBe(1);
    expect(result.violations.map((v) => v.rule)).toEqual([
      'invalid-action-manifest',
      'invalid-action-manifest',
      'invalid-proprietary-license',
      'invalid-version',
      'vendor-brand-leak',
    ]);
  });

  test('enforces canonical homepage/repository rules, custom options, and cross-manifest consistency', () => {
    const invalidUrls = auditDistributionManifests([
      {
        path: 'a/package.json',
        data: {
          version: '1.0.0',
          license: 'UNLICENSED',
          homepage: 'http://gatetest.io',
          repository: 'http://github.com/crclabs-hq/gatetest',
        },
      },
      {
        path: 'b/package.json',
        data: {
          version: '1.0.0',
          license: 'UNLICENSED',
          homepage: 'https://example.com',
          repository: 'https://github.com/other-org/other-repo',
        },
      },
    ]);
    expect(invalidUrls.status).toBe('BLOCKED');
    expect(invalidUrls.violations.map((v) => v.rule)).toEqual([
      'inconsistent-homepage',
      'inconsistent-repository',
      'inconsistent-homepage',
      'inconsistent-repository',
    ]);

    const crossManifestConflict = auditDistributionManifests([
      {
        path: 'first/package.json',
        data: {
          version: '1.0.0',
          license: 'UNLICENSED',
          homepage: 'https://gatetest.io/docs',
          repository: 'https://github.com/crclabs-hq/gatetest',
        },
      },
      {
        path: 'second/package.json',
        data: {
          version: '1.0.0',
          license: 'UNLICENSED',
          homepage: 'https://www.gatetest.io/docs',
          repository: 'https://github.com/crclabs-hq/gatetest-cli',
        },
      },
    ]);
    expect(crossManifestConflict.status).toBe('BLOCKED');
    expect(crossManifestConflict.violations.map((v) => [v.path, v.rule])).toEqual([
      ['second/package.json', 'inconsistent-homepage'],
      ['second/package.json', 'inconsistent-repository'],
    ]);

    const customOptions = auditDistributionManifests(
      [
        {
          path: 'custom/package.json',
          data: {
            version: '2.0.0',
            license: 'UNLICENSED',
            homepage: 'https://example.nz/app',
            repository: 'https://github.com/acme/product-cli',
          },
        },
      ],
      { canonicalHost: 'example.nz', canonicalRepo: 'github.com/acme/product' }
    );
    expect(customOptions).toEqual({
      status: 'PASSED',
      checkedCount: 1,
      violations: [],
    });
  });
});

describe('auditLegalDirectory', () => {
  test('returns NOT CHECKED when repoRoot is invalid, missing legal dir, or empty', () => {
    expect(auditLegalDirectory('')).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });
    expect(auditLegalDirectory(null)).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });

    const repo = makeTempRepo();
    expect(auditLegalDirectory(repo).status).toBe('NOT CHECKED');

    writeFixture(repo, 'website/app/legal', 'not a directory');
    expect(auditLegalDirectory(repo).status).toBe('NOT CHECKED');

    const emptyRepo = makeTempRepo();
    fs.mkdirSync(path.join(emptyRepo, 'website', 'app', 'legal'), { recursive: true });
    expect(auditLegalDirectory(emptyRepo)).toEqual({
      status: 'NOT CHECKED',
      checkedCount: 0,
      violations: [],
    });
  });

  test('recursively audits code files under website/app/legal, ignores node_modules/.next/non-code, and includes support-facts.json', () => {
    const repo = makeTempRepo();
    writeFixture(
      repo,
      'website/app/legal/terms/page.tsx',
      'export default function Terms() { return <main>Proprietary commercial license.</main>; }\n'
    );
    writeFixture(
      repo,
      'website/app/legal/privacy/helper.mjs',
      'export const notice = "GateTest is not open-source software.";\n'
    );
    writeFixture(
      repo,
      'website/app/legal/notes.md',
      'Ignored markdown file mentioning MIT License and open-source.\n'
    );
    writeFixture(
      repo,
      'website/app/legal/node_modules/pkg/index.js',
      'export const bad = "MIT License";\n'
    );
    writeFixture(
      repo,
      'website/app/legal/.next/chunk.js',
      'export const bad = "open-source";\n'
    );
    writeFixture(
      repo,
      'website/app/data/support-facts.json',
      JSON.stringify({ license: 'Proprietary commercial software' })
    );

    const result = auditLegalDirectory(repo);
    expect(result).toEqual({
      status: 'PASSED',
      checkedCount: 3,
      violations: [],
    });
  });

  test('reports violations in legal files and support-facts.json and respects options', () => {
    const repo = makeTempRepo();
    writeFixture(
      repo,
      'website/app/legal/license/page.tsx',
      'export const title = "License";\nexport const body = "Released under the MIT License.";\n'
    );
    writeFixture(
      repo,
      'website/app/data/support-facts.json',
      JSON.stringify({ summary: 'GateTest is an open-source platform.' })
    );

    const withFacts = auditLegalDirectory(repo);
    expect(withFacts.status).toBe('BLOCKED');
    expect(withFacts.checkedCount).toBe(2);
    expect(withFacts.violations.map((v) => [v.path, v.line, v.rule])).toEqual([
      ['website/app/legal/license/page.tsx', 2, 'false-mit-claim'],
      ['website/app/data/support-facts.json', 1, 'false-open-source-claim'],
    ]);

    const withoutFacts = auditLegalDirectory(repo, { includeSupportFacts: false });
    expect(withoutFacts.status).toBe('BLOCKED');
    expect(withoutFacts.checkedCount).toBe(1);
    expect(withoutFacts.violations.map((v) => v.path)).toEqual([
      'website/app/legal/license/page.tsx',
    ]);

    writeFixture(
      repo,
      'custom-legal/terms.ts',
      'export const terms = "Proprietary commercial software.";\n'
    );
    const customDir = auditLegalDirectory(repo, {
      legalRelDir: 'custom-legal',
      includeSupportFacts: false,
    });
    expect(customDir).toEqual({
      status: 'PASSED',
      checkedCount: 1,
      violations: [],
    });
  });
});
