const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

// Tallrig PR #9664: 12 of 23 localhost findings were on-box defaults behind an
// option, an env helper, a schema catch or a named DEFAULT constant. The
// control pair is billing / redirect code, where the wrong host is the bug.
async function findings(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-optfb-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const checks = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.severity !== 'info').map((c) => `${c.n.split(':')[1]}/${c.severity}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl: loopback behind an option, helper, catch or DEFAULT constant', () => {
  it('QUIET: env helper call, optional-chained env read, option chain', async () => {
    assert.deepStrictEqual(await findings('src/a.ts', 'export function read(env) {\n  const trimmed = (key) => {\n    const v = env[key]?.trim();\n    return v ? v : undefined;\n  };\n  return { orchestratorUrl: trimmed("ORCHESTRATOR_URL") ?? "http://127.0.0.1:9002" };\n}\n'), []);
    assert.deepStrictEqual(await findings('src/b.ts', 'const c = { dnsAdminUrl: process.env.DNS_ADMIN_URL?.trim() || "http://127.0.0.1:9053" };\n'), []);
    assert.deepStrictEqual(await findings('src/c.ts', 'const url = (process.env.OPS_AGENT_URL ?? "").trim() || "http://127.0.0.1:9095";\n'), []);
    assert.deepStrictEqual(await findings('src/d.ts', 'const raw = opts.apiBaseUrl ?? readRenamedEnv(process.env, "A", "B") ?? "http://127.0.0.1:3001";\n'), []);
  });
  it('QUIET: schema catch and a *DEFAULT* constant', async () => {
    assert.deepStrictEqual(await findings('src/e.ts', 'const s = z.string().url()\n    .catch("http://127.0.0.1:9053");\n'), []);
    assert.deepStrictEqual(await findings('src/f.ts', 'const OPS_AGENT_DEFAULT_URL = "http://127.0.0.1:9095";\nconst u = raw?.trim() ? raw.trim() : OPS_AGENT_DEFAULT_URL;\n'), []);
    assert.deepStrictEqual(await findings('src/g.ts', 'export const DEPLOY_AGENT_DEFAULT_URL = "http://127.0.0.1:9099";\nconst d = { url: url ? url.trim() : DEPLOY_AGENT_DEFAULT_URL };\n'), []);
    assert.deepStrictEqual(await findings('src/h.ts', 'const DEFAULT_API_URL = "http://127.0.0.1:3001";\nconst u = `${this.opts.baseUrl ?? DEFAULT_API_URL}/p`;\n'), []);
    // control: the same constant dialled raw is still a finding
    assert.deepStrictEqual(await findings('src/h2.ts', 'const DEFAULT_API_URL = "http://127.0.0.1:3001";\nawait fetch(DEFAULT_API_URL);\n'), ['localhost/error']);
  });
  it('QUIET: hardcoded-url-ok in the comment block directly above', async () => {
    assert.deepStrictEqual(await findings('src/i.ts', '// hardcoded-url-ok: the on-box default\n// rest of this file assumes it.\nexport const ENDPOINT = "http://127.0.0.1:9000";\n'), []);
  });
  it('FIRES: a bare literal, and a marker separated by code', async () => {
    assert.deepStrictEqual(await findings('src/j.ts', 'const API = "http://localhost:3000";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/k.ts', '// hardcoded-url-ok\nconst x = 1;\nconst API = "http://localhost:3000";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/l.ts', 'const r = fetch("http://localhost:3000");\n'), ['localhost/error']);
  });
  it('FIRES: env-fallback localhost in billing / redirect code (the wrong host is the bug)', async () => {
    const co = 'export function make(params) {\n  return stripe.checkout.sessions.create({\n    success_url:\n      params.successUrl ??\n      `${process.env.PUBLIC_API_URL ?? "http://localhost:3000"}/billing?success=true`,\n    cancel_url:\n      params.cancelUrl ?? `${process.env.PUBLIC_API_URL ?? "http://localhost:3000"}/pricing`,\n  });\n}\n';
    assert.strictEqual((await findings('apps/api/src/stripe/checkout.ts', co)).length, 2);
    const nonPublic = 'const s = { success_url: `${process.env.APP_URL ?? "http://localhost:3000"}/ok` };\n';
    assert.deepStrictEqual(await findings('src/pay.ts', nonPublic), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/r.ts', 'const dest = opts.returnUrl ?? "http://localhost:3000/billing";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/m.ts', 'function checkoutUrl() {\n  return process.env.BASE ?? "http://localhost:3000/x";\n}\n'), ['localhost/error']);
  });
});
