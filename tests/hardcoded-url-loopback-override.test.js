// hardcodedUrl: a loopback URL that is the default of an env-overridable
// sibling-service address is advisory (info), not a blocking error. Shapes from
// Tallrig (#17805): apps/api/src/trpc/procedures/workersKv.ts:12,
// apps/api/src/automation/mock-fleet/config.ts:78, apps/api/src/email/platform-sender.ts:46.
// A loopback URL with no override stays an error.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

async function severities(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-lb-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const checks = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('hardcoded-url:localhost:')).map((c) => c.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl: env-overridable loopback default is advisory (#17805)', () => {
  it('ADVISORY: process.env["X"] ?? loopback', async () => {
    const out = await severities('src/kv.ts', 'export function kvUrl(): string {\n  return (process.env["WORKERS_KV_SERVICE_URL"] ?? "http://127.0.0.1:8096").replace(/\\/$/, "");\n}\n');
    assert.deepStrictEqual(out, ['info']);
  });
  it('ADVISORY: env helper call ?? loopback', async () => {
    const out = await severities('src/cfg.ts', 'const trimmed = (k) => (process.env[k] ?? "").trim() || undefined;\nexport const c = {\n  orchestratorUrl: trimmed("ORCHESTRATOR_URL") ?? "http://127.0.0.1:9002",\n};\n');
    assert.deepStrictEqual(out, ['info']);
  });
  it('ADVISORY: DEFAULT_* constant in a file that reads the environment', async () => {
    const out = await severities('src/sender.ts', 'const DEFAULT_EMAIL_DOMAIN_URL = "http://127.0.0.1:8788";\nexport const url = process.env.EMAIL_DOMAIN_URL ?? DEFAULT_EMAIL_DOMAIN_URL;\n');
    assert.deepStrictEqual(out, ['info']);
  });
  it('FIRES (error): loopback passed to fetch with no env override', async () => {
    assert.deepStrictEqual(await severities('src/api.ts', 'export const r = () => fetch("http://localhost:3000/api/data");\n'), ['error']);
  });
  it('FIRES (error): a DEFAULT_* constant in a file that never reads the environment', async () => {
    assert.deepStrictEqual(await severities('src/d.ts', 'const DEFAULT_URL = "http://127.0.0.1:9002";\nexport const go = () => fetch(DEFAULT_URL);\n'), ['error']);
  });
  it('FIRES (error): DEFAULT_* constant used raw while the file reads an unrelated env var (review A)', async () => {
    const out = await severities('src/a.js', 'const DEFAULT_API = "http://localhost:3000";\nconst k = process.env.API_KEY;\nasync function go(){ return fetch(DEFAULT_API + "/x"); }\n');
    assert.deepStrictEqual(out, ['error']);
  });
  it('FIRES (error): a non-env function call ?? loopback (review C)', async () => {
    assert.deepStrictEqual(await severities('src/c.js', 'const u = notEnv("ABC") ?? "http://localhost:3000";\nfetch(u);\n'), ['error']);
  });
  it('FIRES (error): a comment naming the fallback does not make a direct use advisory (re-review a)', async () => {
    const out = await severities('src/a.js', 'const DEFAULT_API = "http://localhost:3000";\n// process.env.API ?? DEFAULT_API\nfetch(DEFAULT_API);\n');
    assert.deepStrictEqual(out, ['error']);
  });
  it('FIRES (error): one direct use keeps it an error even if another use is an env fallback (re-review b)', async () => {
    const out = await severities('src/a.js', 'const DEFAULT_API = "http://localhost:3000";\nconst u = process.env.API ?? DEFAULT_API;\nfetch(DEFAULT_API);\n');
    assert.deepStrictEqual(out, ['error']);
  });
  it('FIRES (error): a non-env helper declared above an env-reading function (re-review c)', async () => {
    const out = await severities('src/a.js', 'function notEnv(k){ return k; }\nfunction other(){ return process.env.X; }\nconst u = notEnv("ABC") ?? "http://localhost:3000";\nfetch(u);\n');
    assert.deepStrictEqual(out, ['error']);
  });
});
