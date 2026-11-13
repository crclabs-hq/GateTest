const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const CiSecurityModule = require('../src/modules/ci-security');

function makeResult() {
  return { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
}
async function scan(root) {
  const r = makeResult();
  await new CiSecurityModule().run(r, { projectRoot: root });
  return r;
}
function write(root, content) {
  const dir = path.join(root, '.github', 'workflows');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'w.yml'), content);
}
const HEAD_CHECKOUT = [
  'jobs:', '  b:', '    runs-on: ubuntu-latest', '    steps:',
  '      - uses: actions/checkout@692973e3d937129bcbf40652eb9f2f61becf3332',
  '        with:', '          ref: ${{ github.event.pull_request.head.sha }}', '',
];
const SAFE_CHECKOUT = [
  'jobs:', '  b:', '    runs-on: ubuntu-latest', '    steps:',
  '      - uses: actions/checkout@692973e3d937129bcbf40652eb9f2f61becf3332', '',
];
const has = (r, p) => r.checks.some((c) => c.name.startsWith(p));

describe('ciSecurity pwn-request: on: trigger in every YAML form', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-ci-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const head = (on) => ['permissions: { contents: read }', ...on, ...HEAD_CHECKOUT].join('\n');

  const firing = {
    scalar: ['on: pull_request_target'],
    'flow list': ['on: [pull_request_target, push]'],
    'block list': ['on:', '  - push', '  - pull_request_target'],
    mapping: ['on:', '  pull_request_target:', '    types: [opened]'],
    'flow mapping': ['on: { pull_request_target: { types: [opened] } }'],
    'quoted key': ['"on": pull_request_target'],
    'scalar with comment': ['on: pull_request_target # privileged'],
  };
  for (const [name, on] of Object.entries(firing)) {
    it(`fires pwn-request for ${name}`, async () => {
      write(tmp, head(on));
      assert.ok(has(await scan(tmp), 'ci-security:pwn-request:'));
    });
  }

  it('scalar form without a PR-head checkout is the plain pr-target warning', async () => {
    write(tmp, ['permissions: { contents: read }', 'on: pull_request_target', ...SAFE_CHECKOUT].join('\n'));
    const r = await scan(tmp);
    assert.ok(has(r, 'ci-security:pr-target:'));
    assert.ok(!has(r, 'ci-security:pwn-request:'));
  });

  const quiet = {
    'pull_request (not _target)': ['on: pull_request'],
    'pull_request list': ['on: [pull_request, push]'],
    'word in a comment': ['on: push', '# pull_request_target would be dangerous'],
    'word in a string value': ['on: push', 'env:', '  NOTE: "pull_request_target"'],
    'word in a block-list comment': ['on:', '  - push # not pull_request_target'],
  };
  for (const [name, on] of Object.entries(quiet)) {
    it(`stays quiet for ${name}`, async () => {
      write(tmp, head(on));
      const r = await scan(tmp);
      assert.ok(!has(r, 'ci-security:pwn-request:'));
      assert.ok(!has(r, 'ci-security:pr-target:'));
    });
  }
});

describe('ciSecurity pwn-request: flow sequence spanning lines', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ri-ci2-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const wf = (on) => ['permissions: { contents: read }', ...on, ...HEAD_CHECKOUT].join('\n');

  it('fires for on: [push,\\n  pull_request_target]', async () => {
    write(tmp, wf(['on: [push,', '  pull_request_target]']));
    assert.ok(has(await scan(tmp), 'ci-security:pwn-request:'));
  });
  it('fires for a multi-line list with a comment and a closing bracket line', async () => {
    write(tmp, wf(['on: [', '  push, # main', '  pull_request_target,', ']']));
    assert.ok(has(await scan(tmp), 'ci-security:pwn-request:'));
  });
  it('control: [push,\\n  pull_request] stays quiet', async () => {
    write(tmp, wf(['on: [push,', '  pull_request]']));
    const r = await scan(tmp);
    assert.ok(!has(r, 'ci-security:pwn-request:'));
    assert.ok(!has(r, 'ci-security:pr-target:'));
  });
  it('control: a key after the closed list is not read as a trigger', async () => {
    write(tmp, wf(['on: [push,', '  pull_request]', 'pull_request_target: x']));
    assert.ok(!has(await scan(tmp), 'ci-security:pwn-request:'));
  });
});
