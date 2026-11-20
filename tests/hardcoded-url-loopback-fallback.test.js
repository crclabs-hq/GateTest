const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

// Tallrig 8cf6e5ab5: 6/6 sampled hardcoded-url:localhost findings were on-box
// loopback (env-read fallback, or a health probe on an allocated port).
async function findings(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-lbfb-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const checks = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.severity !== 'info').map((c) => `${c.n.split(':')[1]}/${c.severity}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl: on-box loopback fallback and variable-port probe', () => {
  it('QUIET: env read ?? / || loopback (process.env and Bun.env)', async () => {
    assert.deepStrictEqual(await findings('src/a.ts', 'export const o = process.env.ORCHESTRATOR_URL ?? "http://127.0.0.1:9000";\n'), []);
    assert.deepStrictEqual(await findings('src/b.ts', 'const u = process.env.DNS_ADMIN_URL || "http://127.0.0.1:9100";\n'), []);
    assert.deepStrictEqual(await findings('src/c.ts', 'const u = Bun.env.ORCHESTRATOR_URL ?? "http://127.0.0.1:9000";\n'), []);
    assert.deepStrictEqual(await findings('src/d.ts', 'const u = Bun.env.DNS_ADMIN_URL || "http://localhost:9000";\n'), []);
  });
  it('QUIET: env read with a TS cast or non-null tail', async () => {
    assert.deepStrictEqual(await findings('src/e.ts', 'const u = (process.env.X as string | undefined) ?? "http://127.0.0.1:9000";\n'), []);
    assert.deepStrictEqual(await findings('src/f.ts', 'const u = process.env.X! || "http://127.0.0.1:9000";\n'), []);
  });
  it('QUIET: health probe whose port is an interpolated variable', async () => {
    assert.deepStrictEqual(await findings('src/p.ts', 'const port = await allocPort();\nconst r = await fetch(`http://127.0.0.1:${port}/health`);\n'), []);
    assert.deepStrictEqual(await findings('src/q.ts', 'const r = await fetch(`http://localhost:${port}/health`);\n'), []);
  });
  it('FIRES: a bare loopback literal with no env read, a literal port in a fetch', async () => {
    assert.deepStrictEqual(await findings('src/c1.ts', 'const API = "http://localhost:3000";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/c2.ts', 'const r = fetch("http://localhost:3000/health?p=" + port);\n'), ['localhost/error']);
  });
  it('FIRES: non-loopback hosts behind ?? / || (RFC1918, internal TLD)', async () => {
    assert.deepStrictEqual(await findings('src/n1.ts', 'const r = fetch("http://10.0.0.5/x");\n'), ['private-ip/error']);
    assert.deepStrictEqual(await findings('src/n2.ts', 'const r = process.env.X ?? "http://10.0.0.5/x";\n'), ['private-ip/error']);
    assert.deepStrictEqual(await findings('src/n3.ts', 'const r = process.env.X ?? "http://internal.corp/x";\n'), ['internal-tld/warning']);
  });
  it('FIRES: a public (browser-shipped) env read with a cast or non-null tail', async () => {
    assert.deepStrictEqual(await findings('src/lib/api.ts', 'const u = (process.env.NEXT_PUBLIC_X as string) ?? "http://localhost:3000";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('src/lib/api2.ts', 'const u = process.env.NEXT_PUBLIC_X! ?? "http://localhost:3000";\n'), ['localhost/error']);
  });
  it('FIRES: client bundle keeps firing, env fallback or variable-port fetch', async () => {
    assert.deepStrictEqual(await findings('components/C.tsx', 'const r = process.env.X ?? "http://localhost:3000";\n'), ['localhost/error']);
    assert.deepStrictEqual(await findings('components/D.tsx', 'const r = fetch(`http://localhost:${port}/h`);\n'), ['localhost/error']);
  });
});
