'use strict';

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const path = require('path');
const os = require('os');

const SecretsModule = require('../src/modules/secrets');

function makeResult() {
  return {
    checks: [],
    addCheck(name, passed, details = {}) {
      this.checks.push({ name, passed, ...details });
    },
  };
}

function write(root, rel, content) {
  const full = path.join(root, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
}

async function run(projectRoot) {
  const mod = new SecretsModule();
  const result = makeResult();
  await mod.run(result, { projectRoot });
  return result;
}

// Build synthetic high-entropy keys dynamically so this test file itself
// never carries a literal credential token in source text.
const STRIPE_LIVE_PREFIX = ['sk', 'live'].join('_') + '_';
const STRIPE_LIVE_TAIL = '9kLmNpQrStUvWxYz23456789AbCdEf';
const GH_PREFIX = ['ghp', ''].join('_');
const GH_TAIL = '7zYxWvUtSrQpOnMlKjIhGfEdCbA987654321';
const AWS_PREFIX = ['AK', 'IA'].join('');
const AWS_TAIL = '9Q7M2K4P8R5T3V6W';

describe('AST Secrets Prover — reconstructed & obfuscated vendor credentials (ParseIndex)', () => {
  let tmp;
  beforeEach(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-ast-sec-'));
    write(tmp, '.gitignore', '.env\n*.pem\n*.key\n');
  });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('POSITIVE: catches split-string concat, const-folded, template-literal, array-join, and Base64 vendor keys', async () => {
    const b64Stripe = Buffer.from(STRIPE_LIVE_PREFIX + STRIPE_LIVE_TAIL, 'utf8').toString('base64');
    write(tmp, 'src/concat.js', [
      `const stripe = "${STRIPE_LIVE_PREFIX}" + "${STRIPE_LIVE_TAIL}";`,
      `const PFX = "${GH_PREFIX}";`,
      `const gh = PFX + "${GH_TAIL}";`,
      `const tpl = \`${STRIPE_LIVE_PREFIX}\${"${STRIPE_LIVE_TAIL}"}\`;`,
      `const aws = ["${AWS_PREFIX}", "${AWS_TAIL.slice(0, 8)}", "${AWS_TAIL.slice(8)}"].join("");`,
      `const decoded = Buffer.from("${b64Stripe}", "base64").toString("utf8");`,
      'module.exports = { stripe, gh, tpl, aws, decoded };',
    ].join('\n'));

    const r = await run(tmp);
    const hit = r.checks.find((c) => !c.passed && c.name === 'secrets:src/concat.js');
    assert.ok(hit, 'expected secrets finding on src/concat.js');
    assert.equal(hit.severity, 'error');
    assert.equal(hit.details.length, 5, JSON.stringify(hit.details));
    assert.ok(hit.details.some((d) => d.line === 1));
    assert.ok(hit.details.some((d) => d.line === 3));
    assert.ok(hit.details.some((d) => d.line === 4));
    assert.ok(hit.details.some((d) => d.line === 5));
    assert.ok(hit.details.some((d) => d.line === 6));
  });

  it('POSITIVE: catches TypeScript atob() obfuscated vendor credential', async () => {
    const b64Gh = Buffer.from(GH_PREFIX + GH_TAIL, 'utf8').toString('base64');
    write(tmp, 'src/obfuscated.ts', [
      `export const token: string = atob("${b64Gh}");`,
    ].join('\n'));

    const r = await run(tmp);
    const hit = r.checks.find((c) => !c.passed && c.name === 'secrets:src/obfuscated.ts');
    assert.ok(hit, 'expected secrets finding on src/obfuscated.ts');
    assert.equal(hit.severity, 'error');
  });

  it('NEGATIVE: ignores RegExp assembly, published example keys, placeholders, and benign base64 strings', async () => {
    const benignB64 = Buffer.from('hello world this is normal config text', 'utf8').toString('base64');
    write(tmp, 'src/safe.js', [
      `const matcher = new RegExp("${STRIPE_LIVE_PREFIX}" + "[A-Za-z0-9]{24,}");`,
      'const docExample = "AKIA" + "IOSFODNN7EXAMPLE";',
      `const placeholder = "${STRIPE_LIVE_PREFIX}" + "YOUR_API_KEY_HERE_1234567890";`,
      `const hello = Buffer.from("${benignB64}", "base64").toString("utf8");`,
      'const pemHeaderScaffold = "-----BEGIN " + "RSA " + "PRIVATE KEY-----";',
      `const FIXTURE = ["sk", "live", "${STRIPE_LIVE_TAIL}"].join("_"); // secrets-ok — fixture`,
      'const fixtureSrc = `const k = "${FIXTURE}";`;',
      'module.exports = { matcher, docExample, placeholder, hello, pemHeaderScaffold, fixtureSrc };',
    ].join('\n'));

    const r = await run(tmp);
    const hit = r.checks.find((c) => !c.passed && c.name === 'secrets:src/safe.js');
    assert.equal(hit, undefined, `unexpected finding: ${JSON.stringify(hit)}`);
  });
});
