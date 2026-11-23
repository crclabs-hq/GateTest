// envVars: platform variables are exact documented names, never a prefix. Review of
// PR 10011 (2026-11-23): GITHUB_CLIENT_SECRET, GITHUB_APP_PRIVATE_KEY, RUNNER_SSH_KEY,
// NPM_CONFIG_AUTHTOKEN and NPM_TOKEN were silently skipped (the same on main). Each
// FIRES case sits beside its QUIET twin (the control pair, Doctrine 3).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function errorKeys(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-gr2-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example') && c.severity === 'error').map((c) => c.key).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const js = (code) => errorKeys({ 'src/app.js': code });

describe('platform variables are exact documented names, never a prefix', () => {
  const CI = ['GITHUB_ACTIONS', 'GITHUB_REPOSITORY', 'GITHUB_SHA', 'GITHUB_REF', 'GITHUB_REF_NAME', 'GITHUB_HEAD_REF', 'GITHUB_BASE_REF', 'GITHUB_RUN_ID', 'GITHUB_RUN_NUMBER', 'GITHUB_RUN_ATTEMPT',
    'GITHUB_WORKSPACE', 'GITHUB_EVENT_NAME', 'GITHUB_EVENT_PATH', 'GITHUB_ACTOR', 'GITHUB_SERVER_URL', 'GITHUB_API_URL', 'GITHUB_GRAPHQL_URL', 'GITHUB_JOB', 'GITHUB_OUTPUT', 'GITHUB_ENV',
    'GITHUB_STEP_SUMMARY', 'GITHUB_PATH', 'GITHUB_WORKFLOW', 'GITHUB_ACTION', 'GITHUB_REPOSITORY_OWNER', 'RUNNER_OS', 'RUNNER_ARCH', 'RUNNER_NAME', 'RUNNER_TEMP', 'RUNNER_TOOL_CACHE',
    'RUNNER_DEBUG', 'RUNNER_ENVIRONMENT'];
  const SECRETS = ['GITHUB_CLIENT_SECRET', 'GITHUB_APP_PRIVATE_KEY', 'GITHUB_WEBHOOK_SECRET', 'GITHUB_TOKEN', 'RUNNER_SSH_KEY', 'RUNNER_API_TOKEN', 'RUNNER_REGISTRATION_SECRET',
    'NPM_CONFIG_AUTHTOKEN', 'NPM_CONFIG__AUTH', 'NPM_TOKEN'];
  it('QUIET: every default variable the CI documents', async () => {
    assert.deepStrictEqual(await js(`${CI.map((k, n) => `use${n}(process.env.${k});`).join('\n')}\n`), []);
  });
  it('FIRES: the secrets a customer sets under the same prefixes, and NPM_TOKEN', async () => {
    assert.deepStrictEqual(await js(`${SECRETS.map((k, n) => `use${n}(process.env.${k});`).join('\n')}\n`), [...SECRETS].sort());
  });
});
