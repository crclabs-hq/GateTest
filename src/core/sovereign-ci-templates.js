'use strict';

/**
 * Sovereign Cross-VCS CI Attestation Template Registry & Verifier.
 *
 * Exposes turnkey, zero-egress CI templates for GitHub Actions, GitLab CI,
 * and Forgejo/Gitea Actions, and structurally audits every template against
 * GateTest's own CI security standards (AST YAML parsing, full 40-char SHA
 * action pinning, least-privilege permissions, zero soft-fail, mandatory
 * `GATETEST_AIRGAP=1`, `GATETEST_NO_TELEMETRY=1`, and `GATETEST_ENFORCE_STANDING=1`).
 */

const fs = require('node:fs');
const path = require('node:path');
const { parseWorkflowAst } = require('./ast-ci-yaml');
const { PACKAGE_ROOT } = require('./package-root');

const ROOT = PACKAGE_ROOT;

const TEMPLATE_CATALOG = Object.freeze({
  'github-actions': {
    id: 'github-actions',
    vcs: 'GitHub Actions',
    dialect: 'actions',
    sourcePath: 'integrations/github-actions/sovereign-gate.yml',
    installPath: '.github/workflows/gatetest-sovereign.yml',
  },
  gitlab: {
    id: 'gitlab',
    vcs: 'GitLab CI',
    dialect: 'gitlab',
    sourcePath: 'integrations/gitlab/sovereign-gate.gitlab-ci.yml',
    installPath: '.gitlab-ci.yml',
  },
  forgejo: {
    id: 'forgejo',
    vcs: 'Forgejo / Gitea Actions',
    dialect: 'actions',
    sourcePath: 'integrations/forgejo/sovereign-gate.yml',
    installPath: '.forgejo/workflows/gatetest-sovereign.yml',
  },
});

const REQUIRED_ENV_TOKENS = Object.freeze([
  'GATETEST_AIRGAP',
  'GATETEST_NO_TELEMETRY',
  'GATETEST_ENFORCE_STANDING',
  'GATETEST_FAIL_CLOSED',
]);

const SHA40_RE = /@[0-9a-f]{40}\b/;

function listSovereignTemplates() {
  return Object.values(TEMPLATE_CATALOG).map((entry) => ({ ...entry }));
}

function readSovereignTemplate(id) {
  const entry = TEMPLATE_CATALOG[id];
  if (!entry) throw new Error(`Unknown sovereign CI template: ${id}`);
  const abs = path.join(ROOT, entry.sourcePath);
  const content = fs.readFileSync(abs, 'utf8');
  return { ...entry, absolutePath: abs, content };
}

/**
 * Audit a sovereign CI template string for strict enterprise hardening invariants.
 * @param {string} content Raw YAML workflow content
 * @param {'actions'|'gitlab'} dialect
 * @returns {{ ok: boolean, violations: Array<{ rule: string, message: string, line?: number }> }}
 */
function auditSovereignTemplateContent(content, dialect = 'actions') {
  const violations = [];
  const text = String(content || '');

  for (const token of REQUIRED_ENV_TOKENS) {
    if (!new RegExp(`${token}\\s*:\\s*["']?1["']?`).test(text)) {
      violations.push({
        rule: 'sovereign-ci:missing-env-guard',
        message: `Template must enforce ${token}=1`,
      });
    }
  }

  if (/\|\|\s*true\b/.test(text) || /\bcontinue-on-error\s*:\s*true\b/i.test(text) || /\ballow_failure\s*:\s*true\b/i.test(text)) {
    violations.push({
      rule: 'sovereign-ci:soft-fail-forbidden',
      message: 'Sovereign verification gate must fail closed (no continue-on-error, allow_failure, or || true)',
    });
  }

  if (dialect === 'actions') {
    const ast = parseWorkflowAst(text.split(/\r?\n/));
    const triggerNames = Array.isArray(ast.triggers)
      ? new Set(ast.triggers.map((t) => (typeof t === 'string' ? t : t && t.name)))
      : (ast.triggers instanceof Map || ast.triggers instanceof Set ? ast.triggers : new Set());
    if (triggerNames.has('pull_request_target')) {
      violations.push({
        rule: 'sovereign-ci:pwn-request-forbidden',
        message: 'pull_request_target is forbidden in sovereign verification templates',
      });
    }
    const topPerms = ast.topPermissions || { shorthand: null, scopes: new Map() };
    if (topPerms.shorthand === 'write-all' || (topPerms.scopes && topPerms.scopes.get('contents') === 'write')) {
      violations.push({
        rule: 'sovereign-ci:excessive-permissions',
        message: 'Sovereign verification template must use least-privilege read permissions',
      });
    }
    for (const job of ast.jobs || []) {
      for (const step of job.steps || []) {
        if (step.continueOnError === true) {
          violations.push({
            rule: 'sovereign-ci:soft-fail-step',
            message: `Step "${step.name || 'unnamed'}" sets continue-on-error: true`,
            line: step.line,
          });
        }
        if (step.uses && !step.uses.startsWith('./') && !SHA40_RE.test(step.uses)) {
          violations.push({
            rule: 'sovereign-ci:unpinned-action',
            message: `Action "${step.uses}" must be pinned to a full 40-character commit SHA`,
            line: step.line,
          });
        }
      }
    }
  } else if (dialect === 'gitlab') {
    if (!/\ballow_failure\s*:\s*false\b/.test(text)) {
      violations.push({
        rule: 'sovereign-ci:gitlab-allow-failure-unset',
        message: 'GitLab sovereign template must explicitly set allow_failure: false',
      });
    }
  }

  return { ok: violations.length === 0, violations };
}

function verifyAllSovereignTemplates() {
  const results = {};
  let allOk = true;
  for (const id of Object.keys(TEMPLATE_CATALOG)) {
    const tpl = readSovereignTemplate(id);
    const audit = auditSovereignTemplateContent(tpl.content, tpl.dialect);
    results[id] = { ...tpl, audit };
    if (!audit.ok) allOk = false;
  }
  return { ok: allOk, templates: results };
}

module.exports = {
  TEMPLATE_CATALOG,
  REQUIRED_ENV_TOKENS,
  listSovereignTemplates,
  readSovereignTemplate,
  auditSovereignTemplateContent,
  verifyAllSovereignTemplates,
};
