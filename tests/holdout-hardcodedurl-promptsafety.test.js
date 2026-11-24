'use strict';
// Holdout 2026-11-24: hardcodedUrl:localhost (8 FP) and promptSafety:no-max-tokens (11 FP).
// Each QUIET case is the holdout shape; each FIRES case is the nearest real defect it could hide.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');
const PromptSafetyModule = require('../src/modules/prompt-safety');

async function runModule(Mod, files, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  try {
    for (const [rel, code] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), code);
    }
    const checks = [];
    await new Mod().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks;
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const urlSev = async (rel, code) => (await runModule(HardcodedUrlModule, { [rel]: code }, 'gt-hup-'))
  .filter((c) => !c.p && c.n.startsWith('hardcoded-url:localhost:')).map((c) => c.severity);
const capSev = async (rel, code) => (await runModule(PromptSafetyModule, { [rel]: code }, 'gt-hps-'))
  .filter((c) => !c.p && c.n.startsWith('prompt-safety:no-max-tokens:')).map((c) => c.severity);
const noBlock = (out) => assert.ok(!out.includes('error'), JSON.stringify(out));

describe('hardcodedUrl:localhost holdout shapes', () => {
  it('QUIET: NEXT_PUBLIC env fallback (|| and ??) in a provably server-only module', async () => {
    noBlock(await urlSev('server/util/env.ts', 'export const BASE = process.env.NEXT_PUBLIC_BASE_URL || "https://localhost:8000";\n'));
    noBlock(await urlSev('app/api/env2/route.ts', 'export const BASE = process.env.NEXT_PUBLIC_BASE_URL ?? "https://localhost:8000";\n'));
  });
  it('QUIET: let default overridden under an env check', async () => {
    noBlock(await urlSev('src/lib/config.ts', 'let URL = "http://localhost:9000";\nif (process.env.MEDUSA_URL) URL = process.env.MEDUSA_URL;\nexport default URL;\n'));
  });
  it('QUIET: non-production arm of an env comparison ternary', async () => {
    noBlock(await urlSev('src/lib/base.ts', 'export const base = env.VERCEL_ENV === "production" ? "https://app.example.org" : "http://localhost:3000";\n'));
  });
  it('FIRES: env compare ternaries where localhost is the production arm, or a bare env flag', async () => {
    assert.deepStrictEqual(await urlSev('src/lib/b1.ts', 'export const base = env.NODE_ENV === "test" ? "https://x.io" : "http://localhost:4000";\n'), ['error']);
    assert.deepStrictEqual(await urlSev('src/lib/b2.ts', 'export const base = env.FLAG ? "https://prod.io" : "http://localhost:4000";\n'), ['error']);
    assert.deepStrictEqual(await urlSev('src/lib/b3.ts', 'export const base = env.VERCEL_ENV === "production" ? "http://localhost:4000" : "https://x.io";\n'), ['error']);
  });
  it('QUIET: localhost on the then arm of a development compare, or the else of !== production', async () => {
    noBlock(await urlSev('src/lib/b4.ts', 'export const base = env.NODE_ENV === "development" ? "http://localhost:4000" : "https://x.io";\n'));
    noBlock(await urlSev('src/lib/b5.ts', 'export const base = env.NODE_ENV !== "production" ? "http://localhost:4000" : "https://x.io";\n'));
  });
  it('FIRES: a let whose env-guarded branch does not read env into it', async () => {
    assert.deepStrictEqual(await urlSev('src/lib/c2.ts', 'let URL = "http://localhost:9000";\nif (process.env.X) URL = "http://other";\nexport const go = () => fetch(URL);\n'), ['error']);
  });
  it('QUIET: dummy base for a Unix socket request', async () => {
    noBlock(await urlSev('lib/adapters/http.js', 'const target = socketPath ? "http://localhost" : config.baseURL;\n'));
  });
  it('QUIET: a setup script writing .env', async () => {
    noBlock(await urlSev('lib/db/setup.ts', 'fs.writeFileSync(\n  ".env",\n  `APP_URL=http://localhost:3000\\n`\n);\n'));
  });
  it('FIRES: an unconditional fetch to localhost in production source', async () => {
    assert.deepStrictEqual(await urlSev('src/api.ts', 'export const go = () => fetch("http://localhost:3000/api");\n'), ['error']);
  });
  it('FIRES: a let default that nothing overrides from env', async () => {
    assert.deepStrictEqual(await urlSev('src/lib/c.ts', 'let URL = "http://localhost:9000";\nexport const go = () => fetch(URL);\n'), ['error']);
  });
  it('FIRES: a localhost literal in a call after a .env write has closed', async () => {
    assert.deepStrictEqual(await urlSev('src/w.ts', 'fs.writeFileSync(".env", "A=1");\nexport const go = () => fetch("http://localhost:3000/x");\n'), ['error']);
  });
  it('FIRES: a non-env ternary and a client-bundle public fallback', async () => {
    assert.deepStrictEqual(await urlSev('src/t.ts', 'export const u = flag ? "http://localhost:3000" : other;\n'), ['error']);
    assert.deepStrictEqual(await urlSev('components/P.tsx', 'export const a = process.env.NEXT_PUBLIC_API || "http://localhost:3000";\n'), ['error']);
  });
});

describe('promptSafety:no-max-tokens holdout shapes', () => {
  const sdk = (extra) => `import { streamText } from "ai";\nexport const r = streamText({\n  model,\n  system,\n  messages,${extra}\n});\n`;
  it('ai-sdk with no cap is a warning with an accurate message, never an error', async () => {
    const checks = (await runModule(PromptSafetyModule, { 'app/chat/route.ts': sdk('') }, 'gt-hps-')).filter((c) => !c.p && c.n.startsWith('prompt-safety:no-max-tokens:'));
    assert.deepStrictEqual(checks.map((c) => c.severity), ['warning']);
    assert.ok(!/indefinitely/.test(checks[0].message), checks[0].message);
    assert.match(checks[0].message, /model's own default/);
  });
  it('QUIET: ai-sdk maxOutputTokens / maxTokens (longhand and shorthand)', async () => {
    assert.deepStrictEqual(await capSev('a/r1.ts', sdk('\n  maxOutputTokens: 2000,')), []);
    assert.deepStrictEqual(await capSev('a/r2.ts', sdk('\n  maxTokens: 2000,')), []);
    assert.deepStrictEqual(await capSev('a/r3.ts', sdk('\n  maxOutputTokens,')), []);
  });
  it('langchain ChatGroq: warning without a cap, quiet with maxTokens', async () => {
    const head = 'import { ChatGroq } from "@langchain/groq";\n';
    assert.deepStrictEqual(await capSev('c/a.js', `${head}const m = new ChatGroq({ apiKey, model });\n`), ['warning']);
    assert.deepStrictEqual(await capSev('c/b.js', `${head}const m = new ChatGroq({ apiKey, model, maxTokens: 512 });\n`), []);
    assert.deepStrictEqual(await capSev('c/c.js', `${head}const m = new ChatGroq({ apiKey, model, maxTokens });\n`), []);
  });
  it('FIRES as error: an uncapped call inside a loop with no exit condition', async () => {
    assert.deepStrictEqual(await capSev('loop/a.ts', `import { generateText } from "ai";\nwhile (true) {\n  const r = await generateText({ model, prompt });\n}\n`), ['error']);
  });
  it('control: the same call after the loop has closed is a warning', async () => {
    assert.deepStrictEqual(await capSev('loop/b.ts', `import { generateText } from "ai";\nwhile (true) {\n  break;\n}\nconst r = await generateText({ model, prompt });\n`), ['warning']);
  });
});
