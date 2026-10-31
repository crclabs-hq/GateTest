// envVars: a repo's env MANIFEST (a source file listing every variable with its
// documentation) declares variables the way .env.example does. Shape from
// Tallrig apps/api/src/internal/env-manifest.ts (issue #17805: 100 false errors).
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

const MANIFEST = `export const ENV_MANIFEST = [
  { name: "SESSION_SECRET", level: "required", subsystem: "Core", whenMissing: "no key" },
  { name: "DATABASE_URL", level: "required", subsystem: "DB", whenMissing: "no db" },
  { name: "MODAL_TOKEN_", prefix: true, level: "recommended", subsystem: "Sandbox", whenMissing: "dark" },
  { name: "STRIPE_KEY", level: "deferred", subsystem: "Billing", whenMissing: "off" },
];
`;
const READS = 'export const a = process.env.SESSION_SECRET;\nexport const b = process.env.MODAL_TOKEN_ID;\nexport const c = process.env.NOT_IN_MANIFEST;\n';

async function missing(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-mf-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'OTHER_KEY=\n');
    for (const [f, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(f)), { recursive: true });
      fs.writeFileSync(path.join(root, f), text);
    }
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example')).map((c) => c.n).sort();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('envVars: env manifest is a declaration source', () => {
  it('QUIET: keys (and a prefix entry) the manifest declares', async () => {
    const out = await missing({ 'src/env-manifest.ts': MANIFEST, 'src/app.ts': READS });
    assert.deepStrictEqual(out, ['env-vars:missing-from-example:NOT_IN_MANIFEST']);
  });
  it('FIRES: a key in neither the manifest nor .env.example', async () => {
    const out = await missing({ 'src/env-manifest.ts': MANIFEST, 'src/app.ts': 'export const z = process.env.NEITHER_PLACE;\n' });
    assert.deepStrictEqual(out, ['env-vars:missing-from-example:NEITHER_PLACE']);
  });
  it('FIRES: without the manifest the same reads are missing', async () => {
    const out = await missing({ 'src/app.ts': READS });
    assert.deepStrictEqual(out, [
      'env-vars:missing-from-example:MODAL_TOKEN_ID',
      'env-vars:missing-from-example:NOT_IN_MANIFEST',
      'env-vars:missing-from-example:SESSION_SECRET',
    ]);
  });
  it('FIRES: a file named env-manifest with no documented entries declares nothing', async () => {
    const out = await missing({ 'src/env-manifest.ts': 'export const x = [{ name: "SESSION_SECRET" }];\n', 'src/app.ts': 'export const a = process.env.SESSION_SECRET;\n' });
    assert.deepStrictEqual(out, ['env-vars:missing-from-example:SESSION_SECRET']);
  });
  it('QUIET: map form KEY: { description }', async () => {
    const map = 'export default {\n  API_URL: { description: "x", default: "y" },\n  API_KEY: { description: "x" },\n  API_TTL: { description: "x" },\n};\n';
    assert.deepStrictEqual(await missing({ 'config/env.schema.js': map, 'src/a.js': 'module.exports = process.env.API_KEY;\n' }), []);
  });
});
