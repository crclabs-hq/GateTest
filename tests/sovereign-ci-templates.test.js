'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  listSovereignTemplates,
  readSovereignTemplate,
  auditSovereignTemplateContent,
  verifyAllSovereignTemplates,
} = require('../src/core/sovereign-ci-templates');

describe('Sovereign Cross-VCS CI Attestation Templates (Wave 2.2)', () => {
  it('ships hardened zero-egress templates for GitHub Actions, GitLab CI, and Forgejo/Gitea', () => {
    const list = listSovereignTemplates();
    const ids = list.map((t) => t.id).sort();
    assert.deepStrictEqual(ids, ['forgejo', 'github-actions', 'gitlab']);

    const verification = verifyAllSovereignTemplates();
    assert.strictEqual(verification.ok, true, JSON.stringify(verification.templates, null, 2));

    for (const id of ids) {
      const tpl = readSovereignTemplate(id);
      assert.ok(tpl.content.includes('signMergeAttestation'), `${id} must wire Ed25519 attestation`);
      assert.ok(tpl.content.includes('generateAibomCycloneDx'), `${id} must wire CycloneDX 1.6 AIBOM`);
    }
  });

  it('control: rejects unpinned actions, soft-fail steps, pwn-request triggers, and missing airgap/standing env', () => {
    const unsafeActions = [
      'name: Bad Gate',
      'on:',
      '  pull_request_target:',
      'permissions: write-all',
      'jobs:',
      '  verify:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - name: Soft fail',
      '        continue-on-error: true',
      '        run: npx gatetest || true',
    ].join('\n');

    const res = auditSovereignTemplateContent(unsafeActions, 'actions');
    assert.strictEqual(res.ok, false);
    const rules = new Set(res.violations.map((v) => v.rule));
    assert.ok(rules.has('sovereign-ci:missing-env-guard'));
    assert.ok(rules.has('sovereign-ci:soft-fail-forbidden'));
    assert.ok(rules.has('sovereign-ci:pwn-request-forbidden'));
    assert.ok(rules.has('sovereign-ci:excessive-permissions'));
    assert.ok(rules.has('sovereign-ci:unpinned-action'));
  });
});
