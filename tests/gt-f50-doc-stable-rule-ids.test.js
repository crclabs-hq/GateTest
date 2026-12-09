'use strict';

/**
 * [GT-F.50] Known Issue #223 — rule-id hygiene in `src/modules/documentation.js`.
 *
 * `documentation` must mint stable canonical rule IDs (`docs:readme-link` and
 * `docs:dead-link`) instead of embedding customer link text or file paths into
 * the rule ID, while preserving every distinct broken link's target details.
 *
 * Control pairs (Doctrine 3):
 *   - Positive control 1: broken README link containing characters outside the
 *     rule-id alphabet (e.g. `<(https://broken.example`) -> emits `docs:readme-link`,
 *     passes `isRuleId`, preserves `href` in check fields and normalized finding.
 *   - Positive control 2: two distinct broken links in one Markdown file ->
 *     BOTH reported with `rule === 'docs:dead-link'`, `isRuleId(f.rule) === true`,
 *     distinct targets and lines preserved without collapsing.
 *   - Quiet control: valid relative links and anchored links -> 0 `docs:readme-link`
 *     and 0 `docs:dead-link` findings.
 */
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');

const { makeTempDir } = require('./helpers/tmp-dir');
const DocumentationModule = require('../src/modules/documentation');
const { normalizeFindings } = require('../src/core/finding-registry');
const { fingerprintFindings } = require('../src/core/report-provenance');
const { isRuleId } = require('../website/app/lib/not-checked-copy');

function makeResult() {
  return {
    module: 'documentation',
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function put(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

describe('[GT-F.50] documentation stable link rule IDs (KI #223)', () => {
  let tmp;

  beforeEach(() => {
    tmp = makeTempDir('gt-f50-doc-rule-ids-');
  });

  afterEach(() => {
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  async function runDoc() {
    const result = makeResult();
    await new DocumentationModule().run(result, { projectRoot: tmp });
    const findings = normalizeFindings([result]);
    return { result, findings };
  }

  it('positive control: broken README link with special chars emits stable docs:readme-link passing isRuleId', async () => {
    const weirdHref = '<(https://broken.example';
    put(
      tmp,
      'README.md',
      `# Demo\n\n${'Project overview text. '.repeat(12)}\n\n## Install\n## Usage\n\nSee [malformed](${weirdHref}).\n`,
    );

    const { result, findings } = await runDoc();

    const rawReadmeLinks = result.checks.filter((c) => c.name === 'docs:readme-link' && c.passed === false);
    assert.equal(rawReadmeLinks.length, 1);
    assert.equal(rawReadmeLinks[0].href, weirdHref);
    assert.equal(rawReadmeLinks[0].linkText, 'malformed');
    assert.equal(rawReadmeLinks[0].line, 8);
    assert.ok(rawReadmeLinks[0].message.includes(weirdHref), rawReadmeLinks[0].message);
    assert.ok(rawReadmeLinks[0].suggestion.includes(weirdHref), rawReadmeLinks[0].suggestion);

    const readmeFindings = findings.filter((f) => f.rule === 'docs:readme-link');
    assert.equal(readmeFindings.length, 1);
    assert.equal(isRuleId(readmeFindings[0].rule), true);
    assert.ok(readmeFindings[0].message.includes(weirdHref));
    assert.equal(readmeFindings[0].file, 'README.md');
    assert.equal(readmeFindings[0].line, 8);

    // Every emitted finding from documentation must satisfy isRuleId (no leaked link text in any rule ID).
    for (const f of findings) {
      assert.equal(isRuleId(f.rule), true, `invalid rule id: ${f.rule}`);
      assert.ok(!f.rule.includes(weirdHref), `rule id must not embed href: ${f.rule}`);
    }
  });

  it('positive control: two distinct broken links in one markdown file are both reported under docs:dead-link without collapsing', async () => {
    put(
      tmp,
      'docs/guide.md',
      [
        '# Guide',
        '',
        'First broken link: [Alpha Spec](./missing-alpha.md).',
        'Second broken link: [Beta <(https](<(https://missing.beta).',
        '',
      ].join('\n'),
    );

    const { result, findings } = await runDoc();

    const rawDeadLinks = result.checks.filter((c) => c.name === 'docs:dead-link' && c.passed === false);
    assert.equal(rawDeadLinks.length, 2);
    assert.deepEqual(
      rawDeadLinks.map((c) => ({ file: c.file, line: c.line, href: c.href, linkText: c.linkText })),
      [
        { file: 'docs/guide.md', line: 3, href: './missing-alpha.md', linkText: 'Alpha Spec' },
        { file: 'docs/guide.md', line: 4, href: '<(https://missing.beta', linkText: 'Beta <(https' },
      ],
    );

    const deadFindings = findings.filter((f) => f.rule === 'docs:dead-link');
    assert.equal(deadFindings.length, 2, 'both distinct dead links must survive normalization');
    for (const f of deadFindings) {
      assert.equal(f.rule, 'docs:dead-link');
      assert.equal(isRuleId(f.rule), true);
      assert.equal(f.duplicateOf, null);
      assert.equal(f.file, 'docs/guide.md');
    }
    assert.ok(deadFindings.some((f) => f.message.includes('./missing-alpha.md') && f.line === 3));
    assert.ok(deadFindings.some((f) => f.message.includes('<(https://missing.beta') && f.line === 4));

    // Fingerprints must also remain distinct and deterministic across repeated runs.
    const { result: second } = await runDoc();
    const fp1 = fingerprintFindings([result]);
    const fp2 = fingerprintFindings([second]);
    assert.deepEqual(fp1, fp2);
    const deadFps = fp1.filter((line) => line.includes('|docs:dead-link|'));
    assert.equal(deadFps.length, 2);
    assert.notEqual(deadFps[0], deadFps[1]);
  });

  it('quiet control: valid relative links and anchored links emit zero docs:readme-link and zero docs:dead-link findings', async () => {
    put(tmp, 'docs/setup.md', '# Setup\n\n## Install\n\nReturn to [README](../README.md#usage) or [local](#install).\n');
    put(
      tmp,
      'README.md',
      [
        '# Demo',
        '',
        'A full description of this project for documentation validation. '.repeat(5),
        '',
        '## Install',
        'See [setup](docs/setup.md) and [install anchor](docs/setup.md#install).',
        '',
        '## Usage',
        'Jump to [install](#install) or [external](https://example.com).',
        '',
      ].join('\n'),
    );

    const { findings } = await runDoc();
    assert.equal(findings.filter((f) => f.rule === 'docs:readme-link').length, 0);
    assert.equal(findings.filter((f) => f.rule === 'docs:dead-link').length, 0);
    for (const f of findings) {
      assert.equal(isRuleId(f.rule), true, `invalid rule id: ${f.rule}`);
    }
  });
});
