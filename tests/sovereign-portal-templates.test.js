'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const yaml = require('js-yaml');

const { auditSovereignTemplateContent } = require('../src/core/sovereign-ci-templates');
const { createMergeAttestation } = require('../src/core/merge-attestation');

const ROOT = path.resolve(__dirname, '..');
const PORTAL_CLI = path.join(ROOT, 'bin', 'gatetest-portal.js');
const CONSOLE_CLI = path.join(ROOT, 'bin', 'gatetest-console.js');

const TEMPLATES = Object.freeze([
  { id: 'github-actions', dialect: 'actions', rel: 'integrations/github-actions/sovereign-portal.yml', maxLines: 110 },
  { id: 'gitlab', dialect: 'gitlab', rel: 'integrations/gitlab/sovereign-portal.gitlab-ci.yml', maxLines: 90 },
  { id: 'forgejo', dialect: 'actions', rel: 'integrations/forgejo/sovereign-portal.yml', maxLines: 95 },
]);

const SHA40_PIN_RE = /^[^@\s]+@[0-9a-f]{40}$/;
const UNPINNED_TAG_RE = /\buses:\s*\S+@(?:main|master|v1|v2|v3|v4)\b/i;
const LOOPBACK_RE = /\blocalhost\b|127\.0\.0\.1/i;

function validatePortalTemplate(raw, dialect) {
  const doc = yaml.load(raw);
  const errors = [];
  if (!doc || typeof doc !== 'object') return { doc, errors: ['YAML did not parse to an object'] };
  if (!/GATETEST_NO_TELEMETRY\s*:\s*["']?1["']?/.test(raw)) errors.push('missing GATETEST_NO_TELEMETRY=1');
  if (!raw.includes('gatetest-portal')) errors.push('missing gatetest-portal invocation');
  if (!raw.includes('--export-html')) errors.push('missing --export-html invocation');
  if (!raw.includes('portal-manifest.json')) errors.push('missing portal-manifest.json verification');
  if (/\bcontinue-on-error\s*:\s*true\b/i.test(raw)) errors.push('forbidden continue-on-error: true');
  if (/\ballow_failure\s*:\s*true\b/i.test(raw)) errors.push('forbidden allow_failure: true');
  if (/\|\|\s*true\b/.test(raw)) errors.push('forbidden || true shell swallow');
  if (LOOPBACK_RE.test(raw)) errors.push('forbidden loopback host reference');
  if (UNPINNED_TAG_RE.test(raw)) errors.push('unpinned mutable action tag');

  if (dialect === 'actions') {
    for (const [jobName, job] of Object.entries(doc.jobs || {})) {
      for (const step of job.steps || []) {
        if (step.uses && !SHA40_PIN_RE.test(String(step.uses).trim())) {
          errors.push(`job ${jobName} step uses unpinned ref: ${step.uses}`);
        }
        if (step['continue-on-error'] === true) {
          errors.push(`job ${jobName} step sets continue-on-error: true`);
        }
      }
    }
  }
  const coreAudit = auditSovereignTemplateContent(raw, dialect);
  if (!coreAudit.ok) {
    for (const v of coreAudit.violations) errors.push(`${v.rule}: ${v.message}`);
  }
  return { doc, errors };
}

function collectHtmlFiles(dir, out = []) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) collectHtmlFiles(full, out);
    else if (entry.name.endsWith('.html')) out.push(full);
  }
  return out;
}

describe('Sovereign Compliance Portal CI Templates (Wave 35C)', () => {
  const tempDirs = [];
  after(() => {
    for (const d of tempDirs) fs.rmSync(d, { recursive: true, force: true });
  });

  it('parses all 3 CI templates with js-yaml and enforces zero-egress, fail-closed, SHA-pinned invariants', () => {
    for (const tpl of TEMPLATES) {
      const abs = path.join(ROOT, tpl.rel);
      const raw = fs.readFileSync(abs, 'utf8');
      const lineCount = raw.trimEnd().split(/\r?\n/).length;
      assert.ok(lineCount <= tpl.maxLines, `${tpl.rel} has ${lineCount} lines (limit ${tpl.maxLines})`);

      const { doc, errors } = validatePortalTemplate(raw, tpl.dialect);
      assert.deepStrictEqual(errors, [], `${tpl.rel} failed validation: ${errors.join('; ')}`);
      assert.ok(doc && typeof doc === 'object');

      if (tpl.id === 'github-actions') {
        const job = doc.jobs['publish-sovereign-portal'];
        assert.ok(job, 'GitHub template must define publish-sovereign-portal job');
        const uploadStep = job.steps.find((s) => typeof s.uses === 'string' && s.uses.startsWith('actions/upload-artifact@'));
        assert.ok(uploadStep, 'GitHub template must upload dist/sovereign-portal bundle');
        assert.match(String(uploadStep.with.path), /dist\/sovereign-portal/);
      } else if (tpl.id === 'gitlab') {
        assert.ok(doc.pages, 'GitLab template must define pages job');
        assert.strictEqual(doc.pages.allow_failure, false);
        assert.ok(doc.pages.artifacts.paths.includes('public'), 'GitLab pages must publish public/');
      } else if (tpl.id === 'forgejo') {
        assert.ok(doc.jobs['sovereign-portal'], 'Forgejo template must define sovereign-portal job');
      }
    }
  });

  it('control: rejects unpinned tags, continue-on-error, || true, loopback host, and missing telemetry opt-out', () => {
    const badYaml = [
      'name: Unsafe Portal',
      'on: push',
      'permissions: write-all',
      'jobs:',
      '  publish:',
      '    runs-on: ubuntu-latest',
      '    steps:',
      '      - uses: actions/checkout@v4',
      '      - name: Soft fail',
      '        continue-on-error: true',
      '        run: echo "target=127.0.0.1" && node bin/gatetest-portal.js || true',
    ].join('\n');

    const { errors } = validatePortalTemplate(badYaml, 'actions');
    assert.ok(errors.some((e) => e.includes('GATETEST_NO_TELEMETRY')));
    assert.ok(errors.some((e) => e.includes('continue-on-error')));
    assert.ok(errors.some((e) => e.includes('|| true')));
    assert.ok(errors.some((e) => e.includes('loopback')));
    assert.ok(errors.some((e) => e.includes('unpinned')));
  });

  it('end-to-end dry-run: embedded gatetest-portal and --export-html commands generate verified zero-JS portal', () => {
    const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-portal-tpl-'));
    tempDirs.push(tmpRoot);

    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubPem = publicKey.export({ type: 'spki', format: 'pem' }).toString();
    const privPem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

    const reposDir = path.join(tmpRoot, 'evidence-fleet');
    const repoDir = path.join(reposDir, 'payments-core');
    const outDir = path.join(tmpRoot, 'dist', 'sovereign-portal');
    const pubPath = path.join(tmpRoot, 'sovereign-ed25519.pub.pem');
    fs.mkdirSync(repoDir, { recursive: true });
    fs.writeFileSync(pubPath, pubPem);

    fs.writeFileSync(path.join(repoDir, 'report.json'), JSON.stringify({
      gatetest: { gateStatus: 'PASSED', timestamp: '2026-11-28T00:00:00Z' },
      findings: [],
    }));
    const dsse = createMergeAttestation(
      { passed: true, gateStatus: 'PASSED', results: [] },
      privPem,
      { repo: 'acme/payments-core', commitSha: 'b'.repeat(40) },
    );
    fs.writeFileSync(path.join(repoDir, 'attestation.ed25519.json'), JSON.stringify(dsse));

    const env = { ...process.env, GATETEST_AIRGAP: '1', GATETEST_NO_TELEMETRY: '1', GATETEST_ENFORCE_STANDING: '1', GATETEST_FAIL_CLOSED: '1' };
    const portalRun = spawnSync(process.execPath, [
      PORTAL_CLI, '--repos-dir', reposDir, '--out', outDir, '--pubkey', pubPath, '--title', 'Enterprise Sovereign Compliance Portal', '--json',
    ], { encoding: 'utf8', env });
    assert.strictEqual(portalRun.status, 0, portalRun.stderr || portalRun.stdout);

    const consoleRun = spawnSync(process.execPath, [
      CONSOLE_CLI, '--dir', repoDir, '--pubkey', pubPath, '--export-html', path.join(outDir, 'console-snapshot.html'),
    ], { encoding: 'utf8', env });
    assert.strictEqual(consoleRun.status, 0, consoleRun.stderr || consoleRun.stdout);

    const manifest = JSON.parse(fs.readFileSync(path.join(outDir, 'portal-manifest.json'), 'utf8'));
    assert.strictEqual(manifest.schemaVersion, 1);
    assert.strictEqual(manifest.verdict, 'PASSED');
    assert.strictEqual(manifest.summary.verifiedSignatures, 1);
    assert.match(manifest.portalDigestSha256, /^[0-9a-f]{64}$/);

    const htmlFiles = collectHtmlFiles(outDir);
    assert.ok(htmlFiles.length >= 3, `expected index, repo page, and console snapshot; got ${htmlFiles.length}`);
    for (const file of htmlFiles) {
      const html = fs.readFileSync(file, 'utf8');
      assert.ok(!/<script\b/i.test(html), `zero <script> tags allowed in ${file}`);
    }
  });
});
