const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CiSecurityModule = require('../src/modules/ci-security');
const TerraformModule = require('../src/modules/terraform');
const { compromisedAction } = require('../src/core/ci-compromised');

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });
const hit = (r, rule) => r.checks.filter((c) => c.name.startsWith(`ci-security:${rule}:`) && c.passed === false);

describe('ciSecurity — poisoning, OIDC, compromised actions', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cia-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(content, dir = '.github/workflows') {
    const d = path.join(tmp, dir);
    fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(d, 'w.yml'), content);
    const r = makeResult();
    await new CiSecurityModule().run(r, { projectRoot: tmp });
    return r;
  }

  const head = (on, job) => `name: t\non:\n${on}\npermissions:\n  contents: read\njobs:\n  build:\n    runs-on: ubuntu-latest\n    steps:\n${job}\n`;

  it('cache: restore under pull_request_target FIRES', async () => {
    const r = await scan(head('  pull_request_target:', '      - uses: actions/cache@v4\n        with:\n          path: ~/.npm\n          key: k'));
    assert.strictEqual(hit(r, 'cache-poisoning').length, 1);
  });
  it('cache: restore in a job that runs npm publish FIRES', async () => {
    const r = await scan(head('  push:\n    tags: [v*]', '      - uses: actions/cache@v4\n        with: { path: x, key: k }\n      - run: npm publish'));
    assert.strictEqual(hit(r, 'cache-poisoning').length, 1);
  });
  it('cache: release action in the job FIRES', async () => {
    const r = await scan(head('  push:', '      - uses: actions/cache/restore@v4\n        with: { path: x, key: k }\n      - uses: softprops/action-gh-release@v2'));
    assert.strictEqual(hit(r, 'cache-poisoning').length, 1);
  });
  it('cache: actions/cache/save on push to main stays QUIET', async () => {
    const r = await scan(head('  push:\n    branches: [main]', '      - run: npm ci\n      - uses: actions/cache/save@v4\n        with: { path: x, key: k }'));
    assert.strictEqual(hit(r, 'cache-poisoning').length, 0);
  });
  it('cache: restore in a plain test job on pull_request stays QUIET', async () => {
    const r = await scan(head('  pull_request:', '      - uses: actions/cache@v4\n        with: { path: x, key: k }\n      - run: npm test'));
    assert.strictEqual(hit(r, 'cache-poisoning').length, 0);
  });

  const wr = (steps) => head('  workflow_run:\n    workflows: [CI]\n    types: [completed]', steps);
  it('artifact: cat out.txt >> $GITHUB_ENV after a cross-run download FIRES', async () => {
    const r = await scan(wr('      - uses: actions/download-artifact@v4\n        with:\n          run-id: ${{ github.event.workflow_run.id }}\n          github-token: ${{ github.token }}\n      - run: cat out.txt >> $GITHUB_ENV'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 1);
  });
  it('artifact: gh run download then executing the artifact FIRES', async () => {
    const r = await scan(wr('      - run: |\n          gh run download ${{ github.event.workflow_run.id }} -D art\n          bash art/build.sh'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 1);
  });
  it('artifact: extract to runner.temp and validate before use stays QUIET', async () => {
    const r = await scan(wr('      - uses: actions/download-artifact@v4\n        with:\n          run-id: ${{ github.event.workflow_run.id }}\n          path: ${{ runner.temp }}/pr\n      - run: |\n          n=$(cat "$RUNNER_TEMP/pr/number")\n          [[ "$n" =~ ^[0-9]+$ ]] || exit 1\n          echo "PR=$n" >> "$GITHUB_ENV"'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 0);
  });
  it('artifact: unvalidated variable from the artifact into GITHUB_ENV FIRES', async () => {
    const r = await scan(wr('      - uses: actions/download-artifact@v4\n        with:\n          run-id: ${{ github.event.workflow_run.id }}\n          path: ${{ runner.temp }}/pr\n      - run: |\n          n=$(cat "$RUNNER_TEMP/pr/number")\n          echo "PR=$n" >> "$GITHUB_ENV"'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 1);
  });
  it('artifact: download without run-id (this run) stays QUIET', async () => {
    const r = await scan(wr('      - uses: actions/download-artifact@v4\n      - run: cat out.txt >> $GITHUB_ENV'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 0);
  });
  it('artifact: same steps without a workflow_run trigger stay QUIET', async () => {
    const r = await scan(head('  push:', '      - uses: actions/download-artifact@v4\n        with:\n          run-id: 1\n      - run: cat out.txt >> $GITHUB_ENV'));
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 0);
  });

  const pwn = (perm) => `name: t\non:\n  pull_request_target:\npermissions:\n${perm}\njobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - uses: actions/checkout@v4\n        with:\n          ref: \${{ github.event.pull_request.head.sha }}\n`;
  it('oidc: pwn-request shape with id-token: write FIRES (and pwn-request still fires)', async () => {
    const r = await scan(pwn('  id-token: write\n  contents: read'));
    assert.strictEqual(hit(r, 'oidc-in-untrusted-context').length, 1);
    assert.strictEqual(hit(r, 'pwn-request').length, 1);
  });
  it('oidc: pwn-request shape without id-token stays QUIET', async () => {
    const r = await scan(pwn('  contents: read'));
    assert.strictEqual(hit(r, 'oidc-in-untrusted-context').length, 0);
  });
  it('oidc: id-token: write on a plain push workflow stays QUIET', async () => {
    const r = await scan(head('  push:', '      - run: echo ok').replace('contents: read', 'id-token: write'));
    assert.strictEqual(hit(r, 'oidc-in-untrusted-context').length, 0);
  });

  it('gluecron workflows get the same poisoning rules', async () => {
    const r = await scan(head('  pull_request_target:', '      - uses: actions/cache@v4\n        with: { path: x, key: k }'), '.gluecron/workflows');
    assert.strictEqual(hit(r, 'cache-poisoning').length, 1);
  });
  it('GitLab files are not judged by the GitHub-only rules', async () => {
    fs.writeFileSync(path.join(tmp, '.gitlab-ci.yml'), 'build:\n  script:\n    - cat out.txt >> $GITHUB_ENV\n');
    const r = makeResult();
    await new CiSecurityModule().run(r, { projectRoot: tmp });
    assert.strictEqual(hit(r, 'artifact-poisoning').length, 0);
  });

  it('compromised-actions.json: every entry carries a source URL and an asOf date', () => {
    const { entries } = require('../src/core/data/compromised-actions.json');
    assert.ok(entries.length > 0);
    for (const e of entries) {
      assert.match(e.source, /^https:\/\//, e.action);
      assert.match(e.asOf, /^\d{4}-\d{2}-\d{2}$/, e.action);
    }
  });
  it('compromised: tj-actions tags up to 45.x and the malicious SHA FIRE', async () => {
    for (const ref of ['tj-actions/changed-files@v45', 'tj-actions/changed-files@v44.5.1', 'tj-actions/changed-files@v35.7.7-sec', 'tj-actions/changed-files@0e58ed8671d6b60d0890c21b07f8835ace038e67', 'tj-actions/changed-files@0e58ed8']) {
      assert.ok(compromisedAction(ref), ref);
    }
    const r = await scan(head('  push:', '      - uses: tj-actions/changed-files@v45'));
    assert.strictEqual(hit(r, 'known-compromised-action').length, 1);
  });
  it('compromised: patched tags and a known-good SHA stay QUIET', async () => {
    for (const ref of ['tj-actions/changed-files@v46', 'tj-actions/changed-files@v46.0.1', 'tj-actions/changed-files@v47.0.0', 'tj-actions/changed-files@' + 'a'.repeat(40), 'actions/checkout@v4', 'tj-actions/other@v1']) {
      assert.strictEqual(compromisedAction(ref), null, ref);
    }
  });
  it('compromised: reviewdog/action-setup v1 and its malicious commit FIRE; the fix commit is QUIET', () => {
    assert.ok(compromisedAction('reviewdog/action-setup@v1'));
    assert.ok(compromisedAction('reviewdog/action-setup@f0d342d24037bb11d26b9bd8496e0808ba32e9ec'));
    assert.strictEqual(compromisedAction('reviewdog/action-setup@3f401fe1d58fe77e10d665ab713057375e39b887'), null);
  });
});

describe('terraform — GitHub OIDC trust for any repository', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-tfo-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  async function scan(content, name = 'main.tf') {
    fs.writeFileSync(path.join(tmp, name), content);
    const r = makeResult();
    await new TerraformModule().run(r, { projectRoot: tmp, get: () => undefined });
    return r.checks.filter((c) => c.name.startsWith('terraform:oidc-trust-any-repo:') && c.passed === false);
  }
  const prov = 'arn:aws:iam::123456789012:oidc-provider/token.actions.githubusercontent.com';
  const jsonenc = (cond) => `resource "aws_iam_role" "ci" {\n  name = "ci"\n  assume_role_policy = jsonencode({\n    Version = "2012-10-17"\n    Statement = [{\n      Effect = "Allow"\n      Action = "sts:AssumeRoleWithWebIdentity"\n      Principal = { Federated = "${prov}" }\n      Condition = { ${cond} }\n    }]\n  })\n}\n`;

  it('jsonencode with sub = repo:* FIRES', async () => {
    assert.strictEqual((await scan(jsonenc('StringLike = { "token.actions.githubusercontent.com:sub" = "repo:*" }'))).length, 1);
  });
  it('jsonencode with only an aud condition FIRES', async () => {
    assert.strictEqual((await scan(jsonenc('StringEquals = { "token.actions.githubusercontent.com:aud" = "sts.amazonaws.com" }'))).length, 1);
  });
  it('StringLike with a wildcard owner FIRES', async () => {
    assert.strictEqual((await scan(jsonenc('StringLike = { "token.actions.githubusercontent.com:sub" = ["repo:*/app:*"] }'))).length, 1);
  });
  it('exact repo and branch under StringEquals stays QUIET', async () => {
    assert.strictEqual((await scan(jsonenc('StringEquals = { "token.actions.githubusercontent.com:sub" = "repo:acme/app:ref:refs/heads/main" }'))).length, 0);
  });
  it('repo:acme/* (one owner) stays QUIET', async () => {
    assert.strictEqual((await scan(jsonenc('StringLike = { "token.actions.githubusercontent.com:sub" = "repo:acme/*" }'))).length, 0);
  });
  it('interpolated sub is not judged', async () => {
    assert.strictEqual((await scan(jsonenc('StringEquals = { "token.actions.githubusercontent.com:sub" = "repo:${var.org}/${var.repo}:*" }'))).length, 0);
  });
  it('heredoc JSON with sub "*" FIRES, exact stays QUIET', async () => {
    const h = (sub) => `resource "aws_iam_role" "ci" {\n  assume_role_policy = <<EOF\n{"Statement":[{"Effect":"Allow","Principal":{"Federated":"${prov}"},"Action":"sts:AssumeRoleWithWebIdentity","Condition":{"StringLike":{"token.actions.githubusercontent.com:sub":"${sub}"}}}]}\nEOF\n}\n`;
    assert.strictEqual((await scan(h('*'))).length, 1);
    assert.strictEqual((await scan(h('repo:acme/app:ref:refs/heads/main'))).length, 0);
  });
  it('aws_iam_policy_document data source: wildcard FIRES, exact StringEquals QUIET', async () => {
    const d = (test, val) => `data "aws_iam_policy_document" "trust" {\n  statement {\n    actions = ["sts:AssumeRoleWithWebIdentity"]\n    principals {\n      type = "Federated"\n      identifiers = ["${prov}"]\n    }\n    condition {\n      test = "${test}"\n      variable = "token.actions.githubusercontent.com:sub"\n      values = ["${val}"]\n    }\n  }\n}\n`;
    assert.strictEqual((await scan(d('StringLike', 'repo:*'))).length, 1);
    assert.strictEqual((await scan(d('StringEquals', 'repo:acme/app:ref:refs/heads/main'))).length, 0);
  });
  it('a role that does not trust the GitHub provider stays QUIET', async () => {
    assert.strictEqual((await scan('resource "aws_iam_role" "x" {\n  assume_role_policy = jsonencode({ Statement = [{ Effect = "Allow", Principal = { Service = "ec2.amazonaws.com" }, Action = "sts:AssumeRole" }] })\n}\n')).length, 0);
  });
  it('.tf.json trust with sub repo:* FIRES', async () => {
    const j = JSON.stringify({ resource: { aws_iam_role: { ci: { assume_role_policy: JSON.stringify({ Statement: [{ Principal: { Federated: prov }, Condition: { StringLike: { 'token.actions.githubusercontent.com:sub': 'repo:*' } } }] }) } } } });
    assert.strictEqual((await scan(j, 'main.tf.json')).length, 1);
  });
});
