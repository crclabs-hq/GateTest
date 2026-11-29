'use strict';

// Holdout verdicts (reliability-corpus/verdicts, docs/precision/holdout-{a,b}-2026-11-25-detail.json),
// judged false-positive on code we did not write. Each QUIET row is the real line (or its minimal
// form); each FIRES row is the nearest real defect the exemption could hide (doctrine 3).

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const BashSafetyModule = require('../src/modules/bash-safety');
const ErrorSwallowModule = require('../src/modules/error-swallow');
const HardcodedUrlModule = require('../src/modules/hardcoded-url');

async function run(Module, rel, body, prefix) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-prec-idioms-'));
  try {
    const file = path.join(root, rel);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, body);
    const checks = [];
    await new Module().run({ checks, addCheck(name, passed, meta) { checks.push({ name, passed, ...(meta || {}) }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.name.startsWith(prefix)).map((c) => `${c.name.split(':').slice(0, 2).join(':')}/${c.severity}`);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
const bash = (s) => run(BashSafetyModule, 'scripts/x.sh', `#!/usr/bin/env bash\nset -euo pipefail\n${s}\n`, 'bash-safety:').then((f) => f.filter((x) => !x.includes('devnull-only')));
const swallow = (s) => run(ErrorSwallowModule, 'src/x.js', s, 'error-swallow:catch-noop');
const url = (s, rel = 'src/x.ts') => run(HardcodedUrlModule, rel, s, 'hardcoded-url:localhost');

describe('bash-safety:pipe-true, idempotent cleanup heads (go-gitea, wp-graphql website-e2e-tests.yml:154)', () => {
  it('QUIET: umount, restorecon, chcon, mkdir -p', async () => {
    for (const cmd of ['umount /mnt/x || true',
      'restorecon -R /srv/app || true', 'chcon -t httpd_sys_content_t /srv/app || true', 'mkdir -p "$STATE_DIR" || true']) {
      assert.deepEqual(await bash(cmd), [], cmd);
    }
  });
  it('WARNING, not blocking: kill and pkill (teardown, pinned by bash-safety-teardown.test.js)', async () => {
    assert.deepEqual(await bash('kill $(cat /tmp/p.pid) || true'), ['bash-safety:pipe-true/warning']);
  });
  it('FIRES: mkdir -p chained into real work, and an unlisted helper, keep blocking', async () => {
    assert.deepEqual(await bash('mkdir -p out && ./build_release.sh || true'), ['bash-safety:pipe-true/error']);
    assert.deepEqual(await bash('helper_thing --x || true'), ['bash-safety:pipe-true/error']);
  });
});

describe('bash-safety:pipe-true, the author says the step is optional', () => {
  it('QUIET: a comment on the line, or the comment block right above', async () => {
    assert.deepEqual(await bash('helper_thing --x || true # optional'), []);
    assert.deepEqual(await bash('# best-effort: ignore the failure\nsetfacl -m u:www:rx /srv || true'), []);
  });
  it('FIRES: the same comment over a build, test, curl, push or migration', async () => {
    for (const cmd of ['make build || true', 'npm test || true', 'curl -fsS https://x.test/hook || true', 'git push origin main || true', './migrate.sh || true']) {
      assert.deepEqual(await bash(`# optional\n${cmd}`), ['bash-safety:pipe-true/error'], cmd);
    }
  });
  it('FIRES: an unrelated comment, or one separated from the command by code', async () => {
    assert.deepEqual(await bash('# set up the helper\nhelper_thing --x || true'), ['bash-safety:pipe-true/error']);
    assert.deepEqual(await bash('# optional\necho hi\nhelper_thing --x || true'), ['bash-safety:pipe-true/error']);
  });
});

describe('bash-safety:devnull-swallow, probes stay quiet and real work keeps firing (monica common.sh:122)', () => {
  it('QUIET: the status or output is consumed, or the command is a probe', async () => {
    for (const cmd of ['T=$(command -v foo 2>/dev/null || true)', 'grep -q foo "$f" 2>/dev/null || true',
      'which foo 2>/dev/null || true', 'test -d "$d" 2>/dev/null || true', 'n=$(grep -c foo file 2>/dev/null || true)',
      '_fd=$( { grep -E \'"x"[[:space:]]*:\' "$fj" 2>/dev/null || true; } | head -n 1 )']) {
      assert.deepEqual(await bash(cmd), [], cmd);
    }
  });
  it('FIRES: a deploy or push whose stderr is hidden, also inside a substitution', async () => {
    assert.deepEqual(await bash('git push origin main 2>/dev/null || true'), ['bash-safety:devnull-swallow/error']);
    assert.deepEqual(await bash('x=$(deploy_prod 2>/dev/null || true)'), ['bash-safety:devnull-swallow/error']);
  });
});

describe('error-swallow:catch-noop, a documented best-effort call', () => {
  it('QUIET (warning, not blocking): the comment on the call or right above says optional', async () => {
    assert.deepEqual(await swallow("export async function a() {\n  cache.set('k', 'v').catch(() => {}); // best-effort, optional\n  return 1;\n}\n"), ['error-swallow:catch-noop/warning']);
    assert.deepEqual(await swallow("export async function a() {\n  // Best-effort: the cache write is optional, ignore failure\n  cache.set('k', 'v').catch(() => {});\n  return 1;\n}\n"), ['error-swallow:catch-noop/warning']);
  });
  it('FIRES: no comment, a mutating call, an unrelated or detached comment', async () => {
    const e = ['error-swallow:catch-noop/error'];
    assert.deepEqual(await swallow("export async function a() {\n  setPreference('k', 'v').catch(() => {});\n  return 1;\n}\n"), e);
    assert.deepEqual(await swallow('export async function a(db) {\n  // best-effort\n  await db.commit().catch(() => {});\n  return 1;\n}\n'), e);
    assert.deepEqual(await swallow('export async function a() {\n  await charge(card).catch(() => {}); // optional\n  return 1;\n}\n'), e);
    assert.deepEqual(await swallow("export async function a() {\n  // refresh the widget\n  cache.set('k', 'v').catch(() => {});\n  return 1;\n}\n"), e);
    assert.deepEqual(await swallow("export async function a() {\n  // optional\n  const x = 1;\n  cache.set('k', x).catch(() => {});\n  return 1;\n}\n"), e);
  });
});

describe('hardcoded-url:localhost, ternary chains and dummy bases (axios http.js:825, create-t3-turbo server.ts:16)', () => {
  it('QUIET: a dummy base for a Unix-socket request, with the condition on the line above', async () => {
    assert.deepEqual(await url("const urlBase = socketPath\n  ? 'http://localhost'\n  : platform.origin;\n"), []);
  });
  it('FIRES: a ternary on anything else keeps the loopback a leak', async () => {
    assert.deepEqual(await url("const api = isStaging\n  ? 'http://localhost:4000'\n  : 'https://api.x.test';\n"), ['hardcoded-url:localhost/error']);
  });
  it('QUIET: the last arm of a chain that opens on === "production"', async () => {
    const src = 'const baseUrl =\n  env.VERCEL_ENV === "production"\n    ? `https://${env.PROD_URL}`\n    : env.VERCEL_ENV === "preview"\n      ? `https://${env.VERCEL_URL}`\n      : "http://localhost:3000";\n';
    assert.deepEqual(await url(src), []);
  });
  it('FIRES: a chain with no production compare, or one that names the loopback as the production arm', async () => {
    const noProd = 'const baseUrl =\n  env.VERCEL_ENV === "preview"\n    ? `https://${env.VERCEL_URL}`\n    : env.STAGE === "beta"\n      ? "https://beta.x.test"\n      : "http://localhost:3000";\n';
    assert.deepEqual(await url(noProd), ['hardcoded-url:localhost/error']);
    const negated = 'const baseUrl =\n  env.VERCEL_ENV !== "production"\n    ? "https://x.test"\n    : env.A === "b"\n      ? "https://y.test"\n      : "http://localhost:3000";\n';
    assert.deepEqual(await url(negated), ['hardcoded-url:localhost/error']);
  });
});

describe('hardcoded-url:localhost, a declaration the file says is not for runtime (create-t3-turbo auth-cli.ts:22)', () => {
  const doc = (line) => `/**\n * CLI-only configuration for schema generation.\n * ${line}\n */\nexport const auth = initAuth({\n  baseUrl: "http://localhost:3000",\n  secret: "x",\n});\n`;
  it('QUIET: the comment block above the declaration says NOT intended for runtime use', async () => {
    assert.deepEqual(await url(doc('@warning This configuration is NOT intended for runtime use.')), []);
  });
  it('FIRES: the same declaration with an ordinary comment, or with the warning on a different declaration', async () => {
    assert.deepEqual(await url(doc('Builds the auth object.')), ['hardcoded-url:localhost/error']);
    const other = '/** NOT intended for runtime use. */\nexport const a = 1;\n\nexport const auth = initAuth({\n  baseUrl: "http://localhost:3000",\n});\n';
    assert.deepEqual(await url(other), ['hardcoded-url:localhost/error']);
  });
});

describe('hardcoded-url:localhost, a value only handed to a .env writer (next-saas-starter lib/db/setup.ts:202)', () => {
  const writer = "async function writeEnvFile(vars) {\n  await fs.writeFile(path.join(process.cwd(), '.env'), render(vars));\n}\n";
  it('QUIET: every other use is a value in the object passed to the function that writes .env', async () => {
    assert.deepEqual(await url(`${writer}async function main() {\n  const BASE_URL = 'http://localhost:3000';\n  await writeEnvFile({\n    SECRET,\n    BASE_URL,\n  });\n}\n`), []);
  });
  it('FIRES: the same constant also dialled, or handed to a function that writes nothing', async () => {
    assert.deepEqual(await url(`${writer}async function main() {\n  const BASE_URL = 'http://localhost:3000';\n  await writeEnvFile({ BASE_URL });\n  await fetch(BASE_URL);\n}\n`), ['hardcoded-url:localhost/error']);
    assert.deepEqual(await url("async function register(vars) {\n  await client.post('/x', vars);\n}\nasync function main() {\n  const BASE_URL = 'http://localhost:3000';\n  await register({ BASE_URL });\n}\n"), ['hardcoded-url:localhost/error']);
  });
});
