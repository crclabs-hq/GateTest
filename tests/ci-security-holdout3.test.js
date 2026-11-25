// GT-F.263: ci-security holdout 3 false positives. `inputs.*` of a
// dispatch-only workflow, `inputs.*` of a reusable workflow whose every
// caller passes owner-controlled values, `github.event.repository.name`, and
// `echo "::add-mask::$KEY"` were all reported as errors. Every row has its
// nearest real defect beside it.
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CiSecurityModule = require('../src/modules/ci-security');

function wf(root, name, lines) {
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, name), lines.join('\n') + '\n');
}
async function names(root, kind) {
  const checks = [];
  await new CiSecurityModule().run({ addCheck(n, p) { checks.push({ n, p }); } }, { projectRoot: root });
  return checks.filter((c) => !c.p && c.n.startsWith(`ci-security:${kind}:`)).map((c) => c.n.split(':').slice(2).join(':'));
}
const job = (...run) => ['jobs:', '  go:', '    runs-on: ubuntu-latest', '    steps:', '      - run: |', ...run.map((l) => `          ${l}`)];
const HEAD = ['name: x', 'permissions: { contents: read }'];

describe('ci-security holdout 3 — shell-injection input trust', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci3-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('QUIET: inputs.* of a dispatch-only workflow', async () => {
    wf(tmp, 'd.yml', [...HEAD, 'on:', '  workflow_dispatch:', '    inputs:', '      tag:', '        type: string', ...job('echo "${{ inputs.tag }} ${{ github.event.inputs.tag }}"')]);
    assert.deepStrictEqual(await names(tmp, 'shell-injection'), []);
  });
  it('FIRE: inputs.* when pull_request_target also starts the workflow', async () => {
    wf(tmp, 'd.yml', [...HEAD, 'on:', '  workflow_dispatch:', '  pull_request_target:', ...job('echo "${{ inputs.tag }}"')]);
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
  it('FIRE: inputs.* when issue_comment also starts the workflow', async () => {
    wf(tmp, 'd.yml', [...HEAD, 'on: [workflow_dispatch, issue_comment]', ...job('echo "${{ inputs.tag }}"')]);
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
  it('FIRE: dispatch-only workflow still fires on an attacker-controlled context', async () => {
    wf(tmp, 'd.yml', [...HEAD, 'on: workflow_dispatch', ...job('echo "${{ github.head_ref }} ${{ github.event.issue.title }}"')]);
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
  it('QUIET: github.event.repository.name; FIRE: pull_request.title beside it', async () => {
    wf(tmp, 'r.yml', [...HEAD, 'on: pull_request', ...job('echo "${{ github.event.repository.name }}"', 'echo "${{ github.event.pull_request.title }}"')]);
    assert.deepStrictEqual(await names(tmp, 'shell-injection'), ['.github/workflows/r.yml:10']);
  });
  it('FIRE: the other attacker contexts', async () => {
    wf(tmp, 'a.yml', [...HEAD, 'on: pull_request_target', ...job(
      'echo "${{ github.event.pull_request.body }}"', 'echo "${{ github.event.pull_request.head.ref }}"',
      'echo "${{ github.event.issue.body }}"', 'echo "${{ github.event.comment.body }}"',
      'echo "${{ github.event.review.body }}"', 'echo "${{ github.event.commits[0].message }}"')]);
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 6);
  });

  const reusable = ['on:', '  workflow_call:', '    inputs:', '      ref:', '        type: string', ...job('echo "${{ inputs.ref }}"')];
  const caller = (withLine) => [...HEAD, 'on: push', 'jobs:', '  c:', '    uses: ./.github/workflows/reuse.yml', '    with:', `      ref: ${withLine}`];

  it('QUIET: reusable workflow whose callers pass constants and owner contexts', async () => {
    wf(tmp, 'reuse.yml', [...HEAD, ...reusable]);
    wf(tmp, 'c1.yml', caller('main'));
    wf(tmp, 'c2.yml', caller('${{ github.repository }}'));
    assert.deepStrictEqual(await names(tmp, 'shell-injection'), []);
  });
  it('FIRE: the same reusable workflow with one tainted caller', async () => {
    wf(tmp, 'reuse.yml', [...HEAD, ...reusable]);
    wf(tmp, 'c1.yml', caller('main'));
    wf(tmp, 'c2.yml', caller('${{ github.head_ref }}'));
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
  it('FIRE: tainted caller via pull_request.title', async () => {
    wf(tmp, 'reuse.yml', [...HEAD, ...reusable]);
    wf(tmp, 'c1.yml', caller('${{ github.event.pull_request.title }}'));
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
  it('FIRE: reusable workflow with no visible caller (unknown callers)', async () => {
    wf(tmp, 'reuse.yml', [...HEAD, ...reusable]);
    assert.strictEqual((await names(tmp, 'shell-injection')).length, 1);
  });
});

describe('ci-security holdout 3 — secret-echo and add-mask', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ci3s-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const run = async (...lines) => { wf(tmp, 's.yml', [...HEAD, 'on: push', ...job(...lines)]); return (await names(tmp, 'secret-echo')).length; };

  it('QUIET: echo "::add-mask::$KEY" (and the secrets form)', async () => {
    assert.strictEqual(await run('echo "::add-mask::$APP_PRIVATE_KEY_B64"', 'echo ::add-mask::${{ secrets.TOKEN }}'), 0);
  });
  it('FIRE: plain echo of a secret var, token=, and a masking echo chained to a leaking one', async () => {
    assert.strictEqual(await run('echo $APP_PRIVATE_KEY_B64'), 1);
    assert.strictEqual(await run('echo "token=$API_TOKEN"'), 1);
    assert.strictEqual(await run('echo "::add-mask::$API_TOKEN" && echo "$API_TOKEN"'), 1);
    assert.strictEqual(await run('echo "${{ secrets.TOKEN }}"'), 1);
  });
});
