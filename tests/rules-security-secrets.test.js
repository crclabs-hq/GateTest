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
  it('CONTROL: the key own name says it is ALGOLIA\'s search key', async () => {
    const src = `const ALGOLIA_SEARCH_API_KEY = '${HEX32}';\nconst docsearchApiKey = '${HEX32}';\n`;
    assert.strictEqual(blocking(await run({ 'src/s.js': src })).length, 0);
  });
  it('a bare `search` name is NOT evidence: Bing, Azure and Elastic search keys are 32 hex secrets', async () => {
    for (const name of ['searchApiKey', 'bingSearchApiKey', 'AZURE_SEARCH_API_KEY', 'ELASTIC_SEARCH_API_KEY', 'ALGOLIA_ADMIN_SEARCH_API_KEY']) {
      assert.strictEqual(blocking(await run({ 'src/s.js': `const ${name} = '${HEX32}';\n` })).length, 1, name);
    }
  });
  it('the key own admin/write name vetoes even inside an algolia block', async () => {
    for (const name of ['adminApiKey', 'writeApiKey']) {
      const src = `module.exports = {\n  algolia: {\n    appId: 'X',\n    ${name}: '${HEX32}',\n  },\n};\n`;
      assert.strictEqual(blocking(await run({ 'src/c.js': src })).length, 1, name);
    }
  });
  it('CONTROL: a YAML algolia block (Hugo / Jekyll) stays quiet; a sibling block fires', async () => {
    const inside = `algolia:\n  appId: X\n  apiKey: "${HEX32}"\n`;
    assert.strictEqual(blocking(await run({ 'config.yml': inside })).length, 0);
    const outside = `algolia:\n  appId: X\nbilling:\n  apiKey: "${HEX32}"\n`;
    assert.strictEqual(blocking(await run({ 'config.yml': outside })).length, 1);
    const admin = `algolia:\n  appId: X\n  adminApiKey: "${HEX32}"\n`;
    assert.strictEqual(blocking(await run({ 'config.yml': admin })).length, 1);
  });
});

describe('secrets vs security: one detector per line in a suite holding both (item 4)', () => {
  const SecurityModule = require('../src/modules/security');
  const KEY = 'AKIA' + 'Q7X2P9M4K8R3T6V1';
  async function both(suite) {
    const root = makeTempDir('gt-rules-dup-');
    try {
      fs.writeFileSync(path.join(root, '.gitignore'), 'node_modules/\n.env\n*.pem\n');
      fs.mkdirSync(path.join(root, 'src'));
      fs.writeFileSync(path.join(root, 'src', 'a.js'), `const id = '${KEY}';\n`);
      const config = {
        projectRoot: root, _runnerOptions: { suite }, getSuite: () => ['security', 'secrets'],
        get: () => undefined, getModuleConfig: () => ({}),
      };
      const out = {};
      for (const [name, M] of [['security', SecurityModule], ['secrets', SecretsModule]]) {
        const checks = [];
        await new M().run({ addCheck(id, passed, meta) { checks.push({ id, passed, ...(meta || {}) }); }, addInfo() {} }, config);
        out[name] = checks.filter((c) => !c.passed && /^(?:security:secret:|secrets:src)/.test(c.id)).length;
      }
      return out;
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
  it('in a named suite the key is reported once, by security (secrets defers)', async () => {
    assert.deepStrictEqual(await both('standard'), { security: 1, secrets: 0 });
  });
  it('POSITIVE CONTROL: without a suite secrets reports it itself (no silent loss)', async () => {
    assert.strictEqual((await both(null)).secrets, 1);
  });
});
