const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

// Nyilo src/lib/engine/sandbox.ts:50 — a loopback port-9 (discard) URL used as
// a browser proxy is a deliberate dead end, not a leaked dev address.
async function severities(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-deadproxy-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const checks = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('hardcoded-url:localhost:')).map((c) => c.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl: port-9 loopback proxy is a dead end, not a leak', () => {
  it('QUIET: const DEAD_PROXY used as proxy.server (Nyilo shape)', async () => {
    assert.deepStrictEqual(await severities('src/lib/engine/sandbox.ts', "const DEAD_PROXY = 'http://127.0.0.1:9';\nexport const b = () => browser.launch({ proxy: { server: DEAD_PROXY } });\n"), []);
  });
  it('QUIET: inline proxy server literal and --proxy-server arg', async () => {
    assert.deepStrictEqual(await severities('src/a.ts', "export const o = { proxy: { server: 'http://127.0.0.1:9' } };\n"), []);
    assert.deepStrictEqual(await severities('src/b.ts', "export const args = ['--proxy-server=http://127.0.0.1:9'];\n"), []);
    assert.deepStrictEqual(await severities('src/c.ts', "export const o = { proxyServer: 'http://localhost:9' };\n"), []);
  });
  it('FIRES: a real call to localhost port 9', async () => {
    assert.deepStrictEqual(await severities('src/d.ts', "export const r = () => fetch('http://127.0.0.1:9/api');\n"), ['error']);
  });
  it('FIRES: localhost:3000 and 127.0.0.1:9000 (port 9 is exact)', async () => {
    assert.deepStrictEqual(await severities('src/e.ts', "export const u = fetch('http://localhost:3000');\n"), ['error']);
    assert.deepStrictEqual(await severities('src/f.ts', "export const r = () => fetch('http://127.0.0.1:9000');\n"), ['error']);
  });
  it('FIRES: a DEAD_PROXY-named const holding another port, or never used as a proxy', async () => {
    assert.deepStrictEqual(await severities('src/g.ts', "const DEAD_PROXY = 'http://localhost:8080';\nexport const b = { proxy: { server: DEAD_PROXY } };\n"), ['error']);
    assert.deepStrictEqual(await severities('src/h.ts', "const DEAD_PROXY = 'http://127.0.0.1:9';\nexport const r = () => fetch(DEAD_PROXY);\n"), ['error']);
    assert.deepStrictEqual(await severities('src/i.ts', "const DEAD_PROXY = 'http://127.0.0.1:9';\nexport const b = { proxy: { server: DEAD_PROXY }, api: DEAD_PROXY };\n"), ['error']);
  });
});
