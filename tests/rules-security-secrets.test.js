'use strict';
// RULES-SECURITY items 2, 3, 4: secrets exemptions rest on the finding's own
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

describe('secrets: public-by-design rests on the key own evidence (item 2)', () => {
  it('RED-BEFORE: a comment saying "algolia" does not hide a real key', async () => {
    const src = [
      '// unlike algolia we use our own billing service',
      `const cfg = { apiKey: '${HEX32}' };`,
      '',
    ].join('\n');
    assert.strictEqual(blocking(await run({ 'src/billing.js': src })).length, 1);
  });
  it('a closed algolia block earlier does not cover a later block', async () => {
    const src = [
      "const a = { algolia: { appId: 'X' } };",
      'const billing = {',
      `  apiKey: '${HEX32}',`,
      '};',
      '',
    ].join('\n');
    assert.strictEqual(blocking(await run({ 'src/b.js': src })).length, 1);
  });
  it('an admin/write comment inside the algolia block still vetoes the exemption', async () => {
    const src = `algolia: {\n  // admin key, can write to the index\n  apiKey: '${HEX32}',\n},\n`;
    assert.strictEqual(blocking(await run({ 'src/c.js': src })).length, 1);
  });
  it('CONTROL: apiKey inside its own algolia config object stays quiet', async () => {
    const src = `module.exports = {\n  algolia: {\n    appId: 'BTGPSR4MOE',\n    apiKey: '${HEX32}',\n    indexName: 'x',\n  },\n};\n`;
    assert.strictEqual(blocking(await run({ 'www/docusaurus.config.js': src })).length, 0);
  });
  it('CONTROL: a one-line algolia config stays quiet', async () => {
    const src = `module.exports = { algolia: { appId: 'A', apiKey: '${HEX32}' } };\n`;
    assert.strictEqual(blocking(await run({ 'www/d.config.js': src })).length, 0);
  });
  it('CONTROL: the key own name says it is the search-only key', async () => {
    const src = `const searchApiKey = '${HEX32}';\nconst ALGOLIA_SEARCH_API_KEY = '${HEX32}';\n`;
    assert.strictEqual(blocking(await run({ 'src/s.js': src })).length, 0);
  });
});
