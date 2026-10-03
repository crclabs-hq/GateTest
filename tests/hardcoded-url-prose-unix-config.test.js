// hardcodedUrl — three false-positive shapes from the Gluecron scan
// (2026-10-03 triage, FP shape 10). Each has the real Gluecron line as the
// "stays quiet" fixture and a control that must still fire.
//
//  1. a URL mentioned inside a sentence-like string (ai-client.ts:36,
//     env-health.ts:110, docs/handoff workflow prompt template)
//  2. `fetch("http://localhost/…", { unix: SOCKET })` (broker-agent.ts:92)
//  3. `X || "http://localhost:3000"` where X is config/options/env
//     (vscode-extension/src/extension.ts:21, google-oauth.ts:215)
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const HardcodedUrl = require('../src/modules/hardcoded-url');

async function errorLines(src, file = 'src/mod.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hurl-fp-'));
  try {
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), src);
    const checks = [];
    await new HardcodedUrl().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks
      .filter((c) => !c.p && /^hardcoded-url:(?:localhost|insecure-scheme):/.test(c.n) && (c.severity || 'error') !== 'info')
      .map((c) => c.n.split(':').pop());
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

describe('hardcodedUrl — URL inside a sentence (Gluecron ai-client.ts:36, env-health.ts:110)', () => {
  it('NEGATIVE: example URL inside an error message', async () => {
    assert.deepStrictEqual(await errorLines([
      'export function f(config) {',
      '  throw new Error(',
      '    "AI_PROVIDER is \'openai\' but AI_BASE_URL is not set — point it at an OpenAI-compatible endpoint (e.g. http://localhost:11434)"',
      '  );',
      '}',
    ].join('\n')), []);
  });

  it('NEGATIVE: URL inside an impact message string', async () => {
    assert.deepStrictEqual(await errorLines([
      'export const x = {',
      '  impact:',
      '    "Links in emails/webhooks point at http://localhost:3000 and OAuth fails with redirect_uri_mismatch.",',
      '};',
    ].join('\n')), []);
  });

  it('NEGATIVE: a line in the middle of a multi-line prompt template (docs/handoff workflow)', async () => {
    assert.deepStrictEqual(await errorLines([
      'const PROMPT = `',
      'CONTEXT:',
      '- A local dev server of this branch runs at http://localhost:3000 with an EMBEDDED database holding little data (2-3 users, 1 repo "localadmin/design-preview").',
      '- Authenticated local fetch: ONLY as a cookie, e.g. in bash: curl -s -b "session=$(cat <that file>)" http://localhost:3000/admin/users . NEVER print the token.',
      '`;',
    ].join('\n'), 'docs/handoff/audit.workflow.js'), []);
  });

  it('CONTROL: a bare URL string passed to fetch still fires', async () => {
    assert.deepStrictEqual(await errorLines('export const r = () => fetch("http://localhost:3000/x");\n'), ['1']);
  });

  it('CONTROL: a URL that opens its string, or is glued to code inside a longer string, still fires', async () => {
    assert.deepStrictEqual(await errorLines([
      'export const a = "http://localhost:3000/a ok";',
      'export const b = \'x = fetch("http://localhost:3000/b");\';',
    ].join('\n')), ['1', '2']);
  });

  it('CONTROL: a shell command line that runs curl against localhost still fires', async () => {
    assert.deepStrictEqual(await errorLines('import { execSync } from "child_process";\nexecSync("curl http://localhost:3000/health");\n'), ['2']);
  });
});

describe('hardcodedUrl — fetch with a unix socket (Gluecron broker-agent.ts:92)', () => {
  it('NEGATIVE: fetch(`http://localhost/…`, { unix })', async () => {
    assert.deepStrictEqual(await errorLines([
      'async function dockerFetch(path: string, init: any) {',
      '  return await fetch(`http://localhost/${DOCKER_API}${path}`, {',
      '    unix: DOCKER_SOCKET,',
      '    method: init.method ?? "GET",',
      '  });',
      '}',
    ].join('\n')), []);
  });

  it('CONTROL: the same fetch without `unix:` still fires', async () => {
    assert.deepStrictEqual(await errorLines([
      'async function dockerFetch(path: string, init: any) {',
      '  return await fetch("http://localhost:2375/containers", {',
      '    method: init.method ?? "GET",',
      '  });',
      '}',
    ].join('\n')), ['2']);
  });
});

describe('hardcodedUrl — `X || "http://localhost"` where X is config (Gluecron extension.ts:21, google-oauth.ts:215)', () => {
  it('NEGATIVE: settings lookup with a dev default', async () => {
    assert.deepStrictEqual(await errorLines([
      'function host(): string {',
      '  return (',
      '    vscode.workspace.getConfiguration("gluecron").get<string>("host") ||',
      '    "http://localhost:3000"',
      '  );',
      '}',
    ].join('\n')), []);
  });

  it('NEGATIVE: a local bound from an options property', async () => {
    assert.deepStrictEqual(await errorLines([
      'export function cb(opts: { configuredBaseUrl?: string | null }): string {',
      '  const configured = (opts.configuredBaseUrl || "").trim().replace(/\\/+$/, "");',
      '  if (!configured) {',
      '    const base = configured || "http://localhost:3000";',
      '    return base;',
      '  }',
      '  return configured;',
      '}',
    ].join('\n')), []);
  });

  it('NEGATIVE: an options property directly', async () => {
    assert.deepStrictEqual(await errorLines('export const u = (options) => options.baseUrl || "http://localhost:4000";\n'), []);
  });

  it('CONTROL: a literal-only fallback still fires', async () => {
    assert.deepStrictEqual(await errorLines('export const u = (name) => name || "http://localhost:3000";\n'), ['1']);
  });

  it('CONTROL: a local that is not config-derived still fires', async () => {
    assert.deepStrictEqual(await errorLines([
      'const base = computeBase();',
      'export const u = () => fetch(base || "http://localhost:3000");',
    ].join('\n')), ['2']);
  });
});
