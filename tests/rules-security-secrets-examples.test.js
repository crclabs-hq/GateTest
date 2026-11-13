'use strict';
// RULES-SECURITY item 3: secrets exemptions rest on the finding's own
// evidence; documented example credentials are info, not blocking.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const SecretsModule = require('../src/modules/secrets');

const HEX32 = 'ed8b3896f8e3e2b421e4c38834b915a8';
const AWS_EXAMPLE_ID = 'AKIA' + 'IOSFODNN7EXAMPLE';
const AWS_EXAMPLE_SECRET = 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEX' + 'AMPLEKEY';
const AWS_REAL_SHAPED = 'AKIA' + 'IOSFODNN7EXAMPLF';

async function run(files) {
  const root = makeTempDir('gt-rules-secrets-');
  try {
    fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env\n*.pem\n*.key\n');
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    const result = { addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} };
    await new SecretsModule().run(result, { projectRoot: root });
    return checks.filter((c) => /^secrets:(?!gitignore|tracked)/.test(c.id));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const blocking = (cs) => cs.filter((c) => !c.passed && c.severity !== 'info');

describe('secrets: vendor-documented example credentials are info (item 3)', () => {
  it('RED-BEFORE: the documented AWS pair outside a test tree was a blocking error', async () => {
    const src = `const id = '${AWS_EXAMPLE_ID}';\nconst secret = '${AWS_EXAMPLE_SECRET}';\n`;
    const cs = await run({ 'src/aws.js': src });
    assert.strictEqual(blocking(cs).length, 0);
    const info = cs.filter((c) => !c.passed && c.severity === 'info');
    assert.ok(info.length >= 1);
    assert.match(info[0].message, /documented example value/);
  });
  it('CONTROL: a real-shaped key one character different still blocks', async () => {
    const cs = await run({ 'src/aws.js': `const id = '${AWS_REAL_SHAPED}';\n` });
    assert.strictEqual(blocking(cs).length, 1);
  });
  it('CONTROL: the word EXAMPLE alone does not exempt a different key', async () => {
    const cs = await run({ 'src/aws.js': `const id = 'AKIAQ7X2P9M4REXAMPLE';\n` });
    assert.strictEqual(blocking(cs).length, 1);
  });
  it('CONTROL: near-misses of the documented values are NOT reported as documented examples', async () => {
    // Pins exact-value matching: a prefix / 12-character match would call these documented.
    for (const v of ['AKIAIOSFODNN7EXAMPLF', 'AKIAIOSFODNN7EXAMPLE1', 'xAKIAIOSFODNN7EXAMPLE', 'AKIAIOSFODNN7EXAMPLD']) {
      const cs = await run({ 'src/aws.js': `const k = '${v}';\n` });
      assert.strictEqual(cs.filter((c) => /documented-example/.test(c.id)).length, 0, v);
    }
  });
});
