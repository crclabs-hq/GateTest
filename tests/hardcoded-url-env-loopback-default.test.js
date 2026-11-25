const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

async function severities(rel, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hu-envlb-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), code);
    const checks = [];
    await new HardcodedUrlModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('hardcoded-url:localhost:')).map((c) => c.severity);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const notError = (out) => assert.ok(!out.includes('error'), `expected no error, got ${JSON.stringify(out)}`);

describe('hardcodedUrl: loopback fallback of a server-side env read is not a leak', () => {
  it('QUIET: injected env, bracket read (sazvy mx-bridge.ts:198)', async () => {
    notError(await severities('services/inbound/src/mx-bridge.ts', 'export function target(deps: { env: Record<string, string | undefined> }) {\n  const url = deps.env["MX_BRIDGE_URL"] || "http://127.0.0.1:4100/v1/inbound/tallrig";\n  return url;\n}\n'));
  });
  it('QUIET: process.env.X ?? loopback in server/', async () => {
    notError(await severities('server/api.ts', 'export const base = process.env.API_URL ?? "http://localhost:4000";\n'));
  });
  it('QUIET: env.X || loopback and Deno.env.get ?? loopback', async () => {
    notError(await severities('src/a.ts', 'const u = env.API_URL || "http://localhost:4000";\nexport default u;\n'));
    notError(await severities('src/b.ts', 'export const u = Deno.env.get("API_URL") ?? "http://localhost:4000";\n'));
  });
  it('QUIET: Python os.getenv / os.environ.get (not a scanned language; must stay quiet)', async () => {
    notError(await severities('server/cfg.py', 'import os\nURL = os.getenv("API_URL", "http://localhost:4000")\nURL2 = os.environ.get("API_URL", "http://127.0.0.1:4000")\n'));
  });
  it('FIRES: a bare fetch to localhost', async () => {
    assert.deepStrictEqual(await severities('server/x.ts', 'export const r = () => fetch("http://localhost:3000/api");\n'), ['error']);
  });
  it('QUIET: a NEXT_PUBLIC_* fallback in a provably server-only file (route handler, server/ dir, next.config, server-only import)', async () => {
    const line = 'export const a = process.env.NEXT_PUBLIC_API || "http://localhost:3000";\n';
    notError(await severities('app/api/x/route.ts', line));
    notError(await severities('server/q.ts', line));
    notError(await severities('next.config.js', line));
    notError(await severities('src/lib/s.ts', `import 'server-only';\n${line}`));
    notError(await severities('src/lib/t.server.ts', line));
  });
  it('FIRES: a client wrapper under src/api/ is not server-only (NEXT_PUBLIC, VITE, import.meta.env)', async () => {
    for (const code of [
      'export const a = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";\n',
      'export const a = process.env.VITE_API_URL ?? "http://localhost:4000";\n',
      'export const a = import.meta.env.VITE_API_URL || "http://localhost:4000";\n',
    ]) assert.deepStrictEqual(await severities('src/api/client.ts', code), ['error'], code);
  });
  it('FIRES: a NEXT_PUBLIC_* fallback in a shared lib is inlined into the client bundle', async () => {
    assert.deepStrictEqual(await severities('src/lib/api.ts', 'export const a = process.env.NEXT_PUBLIC_API_URL || "http://localhost:4000";\n'), ['error']);
    assert.deepStrictEqual(await severities('src/lib/util/env.ts', 'export const a = process.env.NEXT_PUBLIC_BASE_URL ?? "https://localhost:8000";\n'), ['error']);
  });
  it('FIRES: a NEXT_PUBLIC_* fallback ships to browsers', async () => {
    assert.deepStrictEqual(await severities('src/lib/y.ts', 'export const a = process.env.NEXT_PUBLIC_API || "http://localhost:3000";\n'), ['error']);
    assert.deepStrictEqual(await severities('src/lib/z.ts', 'export const a = process.env["NEXT_PUBLIC_API"] || "http://localhost:3000";\n'), ['error']);
  });
  it('FIRES: a client-bundle path even with an env fallback', async () => {
    assert.deepStrictEqual(await severities('components/Foo.tsx', 'export const a = process.env.API_URL || "http://localhost:3000";\n'), ['error']);
    assert.deepStrictEqual(await severities('app/dash/page.tsx', 'export const a = deps.env["API_URL"] || "http://localhost:3000";\n'), ['error']);
    assert.deepStrictEqual(await severities('public/app.js', 'const a = env.API_URL || "http://localhost:3000";\n'), ['error']);
  });
  it('FIRES: anything not clearly server-side (review of 79a42b697)', async () => {
    const line = 'export const a = process.env["API_URL"] || "http://localhost:3000";\n';
    for (const rel of ['pages/index.tsx', 'src/x.client.ts', 'src/ui/App.tsx', 'src/hooks/useApi.ts', 'src/Widget.jsx']) {
      assert.deepStrictEqual(await severities(rel, line), ['error'], rel);
    }
    assert.deepStrictEqual(await severities('src/flag.ts', `'use client';\n${line}`), ['error']);
  });
});
