// envVars: a read the code itself guards is not "an unguarded read that boots a
// broken app". Each case is shaped like a real line from the 2026-11-22 holdout
// (rallly, bakerydemo, papermark, hackathon-starter, ai-chatbot, medusa). A
// QUIET case must not produce an ERROR; a FIRES case must produce exactly one.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const EnvVarsModule = require('../src/modules/env-vars');

async function errors(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-env-gr-'));
  try {
    fs.writeFileSync(path.join(root, '.env.example'), 'DATABASE_URL=\n');
    for (const [rel, text] of Object.entries(files)) {
      fs.mkdirSync(path.join(root, path.dirname(rel)), { recursive: true });
      fs.writeFileSync(path.join(root, rel), text);
    }
    const checks = [];
    await new EnvVarsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => !c.p && c.n.startsWith('env-vars:missing-from-example') && c.severity === 'error');
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}
const names = async (files) => (await errors(files)).map((c) => c.key).sort();
const js = (code) => names({ 'src/app.js': code });
const py = (code) => names({ 'app/settings.py': code });

describe('envVars guarded reads: JavaScript, quiet', () => {
  it('fallback on a wrapped call with extra arguments (hackathon-starter app.js)', async () => {
    assert.deepStrictEqual(await js('const LIMIT = parseInt(process.env.RATE_LIMIT_GLOBAL, 10) || 200;\n'), []);
    assert.deepStrictEqual(await js('const N = Number(process.env.RATE_LIMIT_N, 10) ?? 5;\n'), []);
  });
  it('fallback on the same expression', async () => {
    assert.deepStrictEqual(await js("const a = process.env.GREETING_A ?? 'hello';\nconst b = process.env.GREETING_B || 'hi';\n"), []);
  });
  it('truthiness: if, &&, ternary, multi-line condition (papermark lib/utils.ts, resend.ts)', async () => {
    const src = [
      'export function a() {',
      '  if (process.env.HOOK_URL_A) {',
      '    return fetch(process.env.HOOK_URL_A);',
      '  }',
      '}',
      'const on = process.env.FLAG_B && process.env.FLAG_B.toLowerCase();',
      'const c = process.env.FLAG_C ? 1 : 0;',
      'if (',
      '  process.env.NODE_ENV === "production" &&',
      '  process.env.SEGMENT_D',
      ') {',
      '  use(process.env.SEGMENT_D);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await js(src), []);
  });
  it('a negated test whose block returns, the read below in the same function (papermark logStore)', async () => {
    const src = 'function f() {\n  if (!process.env.STORE_URL_E) {\n    return;\n  }\n  return fetch(process.env.STORE_URL_E);\n}\n';
    assert.deepStrictEqual(await js(src), []);
  });
  it('the read opens a ternary on the next line (papermark unsend.ts)', async () => {
    const src = 'const client = process.env.UNSEND_KEY_F\n  ? new Client(process.env.UNSEND_KEY_F)\n  : null;\n';
    assert.deepStrictEqual(await js(src), []);
  });
  it('the FIRST name of an A || B chain has a fallback; the last one does not (rallly sentry); inside Boolean(...) every operand is a presence test (ai-chatbot constants)', async () => {
    const src = 'const dsn = process.env.SENTRY_DSN_G || process.env.NEXT_PUBLIC_SENTRY_DSN_G;\nexport const t = Boolean(\n  process.env.PLAYWRIGHT_URL_G ||\n    process.env.CI_PLAYWRIGHT_G\n);\n';
    assert.deepStrictEqual(await js(src), ['NEXT_PUBLIC_SENTRY_DSN_G']);
  });
  it('a module-level binding tested far below (rallly login-email-form.tsx)', async () => {
    const pad = Array.from({ length: 30 }, (_, k) => `const filler${k} = ${k};`).join('\n');
    const src = `const siteKey = process.env.TURNSTILE_SITE_KEY_H;\n${pad}\nexport const enabled = !!siteKey;\n`;
    assert.deepStrictEqual(await js(src), []);
  });
  it('a binding used in a && condition below (papermark usage.ts)', async () => {
    const src = 'const TOKEN = process.env.AXIOM_TOKEN_I;\nconst SET = process.env.AXIOM_SET_I;\n// sinks\nconst axiom =\n  TOKEN && SET\n    ? make()\n    : null;\n';
    assert.deepStrictEqual(await js(src), []);
  });
  it('a module-level binding first used as Boolean(a || KEY), tested later (papermark usage.ts)', async () => {
    const src = 'const KEY = process.env.POSTHOG_KEY_I2;\nexport const on = () => Boolean(sink || KEY);\nexport function emit() {\n  if (!KEY) return;\n  send(KEY);\n}\n';
    assert.deepStrictEqual(await js(src), []);
  });
  it('FIRES: a module-level binding used before it is tested', async () => {
    const pad = Array.from({ length: 8 }, (_, k) => `step${k}();`).join('\n');
    const src = `const KEY = process.env.USED_FIRST_I3;\nsend(KEY);\n${pad}\nif (!KEY) { warn(); }\n`;
    assert.deepStrictEqual(await js(src), ['USED_FIRST_I3']);
  });
  it('platform-provided: NEXT_PUBLIC_VERCEL_URL, RAILWAY_PUBLIC_DOMAIN, RENDER_EXTERNAL_URL, CI (medusa next-sitemap.js)', async () => {
    const src = 'module.exports = { siteUrl: process.env.NEXT_PUBLIC_VERCEL_URL, a: process.env.RAILWAY_PUBLIC_DOMAIN, b: process.env.RENDER_EXTERNAL_URL, c: process.env.CI };\n';
    assert.deepStrictEqual(await js(src), []);
  });
  it('assignment', async () => {
    assert.deepStrictEqual(await js('process.env.API_BASE_URL_J = "https://x.test";\n'), []);
  });
});

describe('envVars guarded reads: JavaScript, fires', () => {
  it('an unguarded read of a key missing from the example file', async () => {
    assert.deepStrictEqual(await js('const key = process.env.STRIPE_SECRET_KEY;\nstripe.charge(key);\n'), ['STRIPE_SECRET_KEY']);
  });
  it('a bare read passed on, with a cast or assertion (papermark redis.ts, fraud-prevention.ts)', async () => {
    assert.deepStrictEqual(await js('const r = new Redis({ url: process.env.UPSTASH_URL_K as string, id: process.env.LIST_ID_K! });\n'), ['LIST_ID_K', 'UPSTASH_URL_K']);
  });
  it('a test of a DIFFERENT key does not guard', async () => {
    assert.deepStrictEqual(await js('if (process.env.OTHER_KEY_L) {\n  call(process.env.SECRET_KEY_L);\n}\n'), ['SECRET_KEY_L']);
  });
  it('a test more than six lines above does not guard', async () => {
    const pad = Array.from({ length: 9 }, (_, k) => `step${k}();`).join('\n');
    assert.deepStrictEqual(await js(`if (process.env.FAR_KEY_M) { a(); }\n${pad}\ncall(process.env.FAR_KEY_M);\n`), ['FAR_KEY_M']);
  });
  it('the first alternative of a chain is guarded, the last and a lone read beside it are not', async () => {
    assert.deepStrictEqual(await js('const a = process.env.ALT_A_N || process.env.ALT_B_N;\nconst b = process.env.SOLO_N;\nuse(b);\n'), ['ALT_B_N', 'SOLO_N']);
  });
  it('a local binding never tested stays unguarded', async () => {
    assert.deepStrictEqual(await js('function f() {\n  const k = process.env.LOCAL_KEY_O;\n  return sign(k);\n}\n'), ['LOCAL_KEY_O']);
  });
});

describe('envVars guarded reads: Python', () => {
  it('QUIET: read inside `if "X" in os.environ:` (bakerydemo base.py, production.py)', async () => {
    const src = [
      'import os',
      'if "CSP_FONT_SRC" in os.environ:',
      '    CSP_FONT_SRC = os.environ.get("CSP_FONT_SRC").split(",")',
      'if "PRIMARY_HOST" in os.environ:',
      '    WAGTAILADMIN_BASE_URL = "https://{}".format(os.environ["PRIMARY_HOST"])',
      'if "BUCKET_NAME" in os.environ:',
      '    BUCKET_NAME = os.getenv("BUCKET_NAME")',
      '',
    ].join('\n');
    assert.deepStrictEqual(await py(src), []);
  });
  it('QUIET: read nested deeper inside the guarded block, under a multi-line `and` condition', async () => {
    const src = [
      'import os',
      'if (',
      '    "CDN_TOKEN" in os.environ',
      '    and "CDN_BEARER" in os.environ',
      '):',
      '    if "CDN_TOKEN" in os.environ:',
      '        cfg = {"TOKEN": os.environ["CDN_TOKEN"]}',
      '    else:',
      '        cfg = {"B": os.environ["CDN_BEARER"]}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await py(src), []);
  });
  it('FIRES: the same shape under an `or` outer condition (bakerydemo): one test of the key is not proved by the other', async () => {
    const src = [
      'import os',
      'if (',
      '    "CDN_TOKEN_3" in os.environ',
      '    or "CDN_BEARER_3" in os.environ',
      '):',
      '    if "CDN_TOKEN_3" in os.environ:',
      '        cfg = {"TOKEN": os.environ["CDN_TOKEN_3"]}',
      '    else:',
      '        cfg = {"B": os.environ["CDN_BEARER_3"]}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await py(src), ['CDN_BEARER_3']);
  });
  it('QUIET: .get with a default, `or` fallback and the inline conditional', async () => {
    const src = 'import os\na = os.environ.get("PY_A_DEFAULT", "x")\nb = os.environ.get("PY_B_OR") or "y"\nc = os.environ["PY_C_COND"] if "PY_C_COND" in os.environ else "z"\n';
    assert.deepStrictEqual(await py(src), []);
  });
  it('QUIET: `if os.environ.get("X"):` header', async () => {
    assert.deepStrictEqual(await py('import os\nif os.environ.get("PY_D_HDR"):\n    run(os.environ["PY_D_HDR"])\n'), []);
  });
  it('FIRES: os.environ["X"] with no guard', async () => {
    assert.deepStrictEqual(await py('import os\nk = os.environ["PY_UNGUARDED"]\n'), ['PY_UNGUARDED']);
  });
  it('FIRES: a guard on a DIFFERENT key (bakerydemo ZONEID under a token test)', async () => {
    const src = 'import os\nif "CDN_TOKEN_2" in os.environ:\n    z = os.environ["CDN_ZONE_2"]\n';
    assert.deepStrictEqual(await py(src), ['CDN_ZONE_2']);
  });
  it('FIRES: the else branch of the guard is not guarded', async () => {
    const src = 'import os\nif "ELSE_KEY" in os.environ:\n    a = 1\nelse:\n    b = os.environ["ELSE_KEY"]\n';
    assert.deepStrictEqual(await py(src), ['ELSE_KEY']);
  });
  it('FIRES: `.get("X")` with no default and no test', async () => {
    assert.deepStrictEqual(await py('import os\nx = os.environ.get("PY_NO_DEFAULT").split(",")\n'), ['PY_NO_DEFAULT']);
  });
});

const env = (server, runtime, extra = '') => `import { createEnv } from "@t3-oss/env-nextjs";\nimport * as z from "zod";\nexport const env = createEnv({\n  server: {\n${server}\n  },\n  runtimeEnv: {\n${runtime}\n  },\n});\n${extra}`;

describe('envVars guarded reads: runtimeEnv map feeding a validated schema (rallly env.ts)', () => {
  const schemaFile = (server, runtime) => ({ 'apps/web/src/env.ts': env(server, runtime) });
  it('QUIET: optional and defaulted entries, one runtimeEnv line each', async () => {
    const server = [
      '    OIDC_NAME: z.string().default("OpenID Connect"),',
      '    OIDC_DISCOVERY_URL: z.string().optional(),',
      '    SMTP_DEBUG: z.enum(["true", "false"]).optional(),',
      '    EMAIL_PROVIDER: z.enum(["smtp", "ses"]).default("smtp"),',
      '    MULTI_LINE_FLAG: z',
      '      .enum(["true", "false"])',
      '      .default("true"),',
    ].join('\n');
    const runtime = ['OIDC_NAME', 'OIDC_DISCOVERY_URL', 'SMTP_DEBUG', 'EMAIL_PROVIDER', 'MULTI_LINE_FLAG'].map((k) => `    ${k}: process.env.${k},`).join('\n');
    assert.deepStrictEqual(await names(schemaFile(server, runtime)), []);
  });
  it('QUIET: a bare read elsewhere of a key the schema marks optional', async () => {
    const files = schemaFile('    POSTHOG_HOST_P: z.url().optional(),', '    POSTHOG_HOST_P: process.env.POSTHOG_HOST_P,');
    files['packages/posthog/client.ts'] = 'posthog.init(k, { api_host: process.env.POSTHOG_HOST_P });\n';
    assert.deepStrictEqual(await names(files), []);
  });
  it('FIRES once, at the schema line: a required entry missing from the example', async () => {
    const server = '    DATABASE_URL: z.url(),\n    SECRET_PASSWORD: z.string().min(32),\n    SUPPORT_EMAIL: z.email(),';
    const runtime = '    DATABASE_URL: process.env.DATABASE_URL,\n    SECRET_PASSWORD: process.env.SECRET_PASSWORD,\n    SUPPORT_EMAIL: process.env.SUPPORT_EMAIL,';
    const found = await errors(schemaFile(server, runtime));
    assert.deepStrictEqual(found.map((c) => c.key).sort(), ['SECRET_PASSWORD', 'SUPPORT_EMAIL']);
    const secret = found.find((c) => c.key === 'SECRET_PASSWORD');
    assert.strictEqual(secret.file, 'apps/web/src/env.ts');
    assert.strictEqual(secret.line, 6, 'reported at the schema entry, not at the runtimeEnv line');
    assert.match(secret.message, /required entry of the validated env schema/);
  });
  it('FIRES: a required entry read bare elsewhere is still one finding, not one per read', async () => {
    const files = schemaFile('    SECRET_Q: z.string().min(32),', '    SECRET_Q: process.env.SECRET_Q,');
    files['src/use.ts'] = 'sign(process.env.SECRET_Q);\n';
    assert.deepStrictEqual(await names(files), ['SECRET_Q']);
  });
});
