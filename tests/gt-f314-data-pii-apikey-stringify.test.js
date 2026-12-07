'use strict';
/**
 * GT-F.314 (KI 257): `data:pii` treats a bare `apiKey` (and `api_key` / `api-key`)
 * inside `JSON.stringify(...)` as sensitive, while keeping quiet neighbours
 * (row ids, prefixes, hashes, boolean presence flags, redacted/masked values,
 * HTTP request bodies, prose strings, and `// pii-ok:` suppressions) quiet.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir, removeTempDir } = require('./helpers/tmp-dir');
const { assertNotSuperlinear } = require('./helpers/bounded-work');
const DataIntegrity = require('../src/modules/data-integrity');
const { namesCredential } = require('../src/core/record-id-names');

const FIRE = [
  'JSON.stringify({ apiKey })',
  'JSON.stringify({ user, apiKey })',
  'JSON.stringify({ userId, apiKey: config.apiKey })',
  'JSON.stringify({ apiKey: k })',
  'JSON.stringify({ api_key: k })',
  'JSON.stringify({ api_key })',
  'JSON.stringify({ "api-key": k })',
  'JSON.stringify({ API_KEY: process.env.API_KEY })',
  'JSON.stringify({ openaiApiKey: key })',
  'JSON.stringify({ stripe_api_key })',
  'JSON.stringify(apiKey)',
  'JSON.stringify(config.apiKey)',
  'JSON.stringify([userId, apiKey])',
  'JSON.stringify({ key: config.apiKey })',
  'JSON.stringify({ apiKeyId: config.apiKey })',
  'JSON.stringify({ apiKeyId: process.env.API_KEY_ID })',
  'JSON.stringify({ apiKeyPrefix: config.apiKey })',
  'JSON.stringify({ apiKeyHash: apiKey })',
  'JSON.stringify({ hasApiKey: config.apiKey })',
  'JSON.stringify({ apiKeyConfigured: apiKey })',
  'JSON.stringify({ apiKey: "sk-live-1234567890abcdef" })', // merjax:allow-secret
  'JSON.stringify({ apiKey: apiKey ?? null })',
  'JSON.stringify({ apiKey: getKey() })',
  'JSON.stringify({ apiKey: mask(k) + config.apiKey })',
  'JSON.stringify({ apiKey: unmask(k) })',
  'JSON.stringify({ apiKey: k ? k : "[REDACTED]" })',
  'JSON.stringify({ apiKey: config.apiKey ?? "[REDACTED]" })',
  'JSON.stringify({ error: "key=" + apiKey + "!" })',
  'JSON.stringify({ error: `key=${apiKey}` })',
  'JSON.stringify({ apiKey2: rawKey })',
  'JSON.stringify({ ...apiKeys })',
];

const QUIET = [
  'JSON.stringify({ ok: true, userId })',
  'JSON.stringify({ ok: true, id })',
  'JSON.stringify({ apiKeyId })',
  'JSON.stringify({ apiKeyId: rec.id, apiKeyPrefix: "gt_" })',
  'JSON.stringify({ api_key_id: row.id })',
  'JSON.stringify({ apiKeyPrefix })',
  'JSON.stringify({ apiKeyPrefix: rec.prefix })',
  'JSON.stringify({ apiKeyPrefix: rec.apiKeyPrefix })',
  'JSON.stringify({ apiKeyHash })',
  'JSON.stringify({ apiKeyHash: rec.hash })',
  'JSON.stringify({ apiKeyHash: sha256(apiKey) })',
  'JSON.stringify({ hasApiKey: true })',
  'JSON.stringify({ hasApiKey: Boolean(k) })',
  'JSON.stringify({ hasApiKey: Boolean(config.apiKey) })',
  'JSON.stringify({ hasApiKey: !!config.apiKey })',
  'JSON.stringify({ apiKeyConfigured: Boolean(key) })',
  'JSON.stringify({ apiKeyConfigured: config.apiKey !== undefined })',
  'JSON.stringify({ apiKeyLast4: rec.last4 })',
  'JSON.stringify({ apiKey: "[REDACTED]" })',
  'JSON.stringify({ apiKey: "***" })',
  'JSON.stringify({ apiKey: mask(k) })',
  'JSON.stringify({ apiKey: mask(config.apiKey) })',
  'JSON.stringify({ apiKey: utils.redactApiKey(k) })',
  'JSON.stringify({ apiKey: mask(k) ?? null })',
  'JSON.stringify({ apiKey: k ? "[REDACTED]" : null })',
  'JSON.stringify({ apiKey: null })',
  'JSON.stringify({ type: "apiKey", name: "X-API-Key", in: "header" })',
  'JSON.stringify({ error: "Missing apiKey header" })',
  'JSON.stringify({ id: rec.apiKeyId })',
];

async function scanLine(code) {
  const root = makeTempDir('gt-f314-apikey-');
  try {
    fs.mkdirSync(path.join(root, 'src'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'audit.ts'), `${code}\n`);
    const result = { checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } };
    await new DataIntegrity().run(result, { projectRoot: root });
    return result.checks.filter((c) => !c.passed && c.name.startsWith('data:pii:Sensitive data serialized'));
  } finally {
    removeTempDir(root);
  }
}

describe('GT-F.314: data:pii flags bare apiKey inside JSON.stringify with quiet-neighbour controls', () => {
  for (const s of FIRE) {
    it(`FIRES: ${s}`, async () => {
      const hits = await scanLine(`export const out = ${s};`);
      assert.strictEqual(hits.length, 1, `expected FIRES for ${s}, got ${JSON.stringify(hits)}`);
    });
  }

  for (const s of QUIET) {
    it(`QUIET: ${s}`, async () => {
      const hits = await scanLine(`export const out = ${s};`);
      assert.strictEqual(hits.length, 0, `expected QUIET for ${s}, got ${JSON.stringify(hits)}`);
    });
  }

  it('QUIET: inline // pii-ok: suppression silences bare apiKey serialization', async () => {
    const hits = await scanLine('export const out = JSON.stringify({ apiKey }); // pii-ok: test fixture');
    assert.strictEqual(hits.length, 0, `expected suppression to silence hit, got ${JSON.stringify(hits)}`);
  });

  it('QUIET: HTTP request body: JSON.stringify({ apiKey }) remains exempt', async () => {
    const hits = await scanLine('export const req = { method: "POST", body: JSON.stringify({ apiKey }) };');
    assert.strictEqual(hits.length, 0, `expected request body to remain quiet, got ${JSON.stringify(hits)}`);
  });

  it('QUIET: prose mentioning apiKey after JSON.stringify(ok) stays quiet', async () => {
    const hits = await scanLine('export const msg = JSON.stringify({ ok: true }) + " missing apiKey";');
    assert.strictEqual(hits.length, 0, `expected prose after call to stay quiet, got ${JSON.stringify(hits)}`);
  });

  it('LINEAR: pathological apiKey + mask/whitespace inputs remain O(n)', async () => {
    const shapes = {
      'apiKey + whitespace tail': (n) => `apiKey: config.apiKey${' '.repeat(n)}x`,
      'unterminated mask call': (n) => `apiKey: mask(${'a'.repeat(n)}`,
      'repeated mask calls': (n) => `{ ${'apiKey: mask(k), '.repeat(Math.ceil(n / 17))} }`,
    };
    for (const [label, make] of Object.entries(shapes)) {
      await assertNotSuperlinear(assert, label, (n) => {
        const s = make(n);
        return () => namesCredential(s);
      }, { sizes: [10000, 80000] });
    }
  });
});
