'use strict';

// =============================================================================
// secrets / security:secret — values that are not secrets, one finding per line
// =============================================================================
// A full scan of a large TypeScript repo (2026-10-31) blocked on values that
// authenticate nothing, and listed some lines twice (as `security:secret` and
// as `secrets`). Classes (all synthetic here, none copied from that repo):
//   a  an env-var NAME as the value        apiKey: "VULTR_API_KEY"
//   b  prose describing a credential       install_token: "app installation token"
//   c  a role label in an env slot         POSTGRES_PASSWORD: "password"
//   d  a dunder sentinel constant          "__app_secret_undecryptable__"
//   e  the tail of a string literal        indexOf('csrf_token=') ... 'x'
//   f  placeholders, incl. HTML-escaped    user:&lt;password&gt;@host
//   g  hosts on the reserved .invalid TLD
//   h  negative-probe tokens               glcr_garbage
//   i  an alias map of env-var names       OLD_API_KEY: "NEW_API_KEY"
// The one definition is src/core/secret-value-shape.js; both rules import it.
// Every class has its firing twin below, and the recall controls never move:
// a real key, a real connection-string password, a provider-prefixed token,
// including under names that contain "password" or "key".
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const SecretsModule = require('../src/modules/secrets');
const SecurityModule = require('../src/modules/security');
const { TestResult } = require('../src/core/runner');
const shape = require('../src/core/secret-value-shape');
const { GateTestConfig } = require('../src/core/config');

// Assembled at run time so no literal credential sits in this file.
const REAL_KEY = ['Xk9fP2mQ', '7rT4wZ8v', '1x3Y'].join('');
const REAL_PW = ['Xk9fP2mQ', '7rT4wZ8v'].join('');
const GITHUB_PAT = ['ghp', '_', 'Q7x2P9m4K8r3T6v1W5y8Z0a3B6c9D2e5F8g1H4j7'].join('');

async function scan(body, name = 'src/a.ts', suite = null) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-nonsecret-'));
  try {
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"t","version":"1.0.0"}\n');
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true });
    fs.writeFileSync(path.join(root, name), body);
    // A named suite is what makes `secrets` leave to security:secret the lines
    // it reports too; a bare call (the default here) keeps both rules whole.
    const config = suite
      ? Object.assign(Object.create(new GateTestConfig(root)), { projectRoot: root, _runnerOptions: { suite } })
      : { projectRoot: root };
    const secrets = [];
    const sink = { addCheck(id, passed, meta) { if (!passed && /^secrets:(?!gitignore|tracked)/.test(id)) secrets.push(meta.line); }, addInfo() {} };
    await new SecretsModule().run(sink, config);
    const result = new TestResult('security', { projectRoot: root });
    result.start();
    // `security` runs `npm audit --json` for any project with a package.json: a ~250 ms child process
    // per scan here (offline), seconds and a network call on a runner, and this file makes ~130 scans.
    // It judges dependencies, not the `security:secret:` lines this file reads, so it is not spawned.
    const security_ = new SecurityModule();
    security_._exec = () => ({ exitCode: 0, stdout: '', stderr: '' });
    await security_.run(result, config);
    const security = result.checks.filter((c) => !c.passed && c.name.startsWith('security:secret:')).map((c) => c.line);
    return { secrets, security, all: [...secrets, ...security] };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const quiet = async (body, why) => assert.deepStrictEqual((await scan(body)).all, [], why);
const fires = async (body, why) => assert.ok((await scan(body)).all.length >= 1, why);

describe('class a/i: an env-var name as the value', () => {
  it('quiet: apiKey: "VULTR_API_KEY"', () => quiet('const c = { apiKey: "VULTR_API_KEY" };\n'));
  it('quiet: an alias map of env names', () => quiet('const A = { OLD_API_KEY: "NEW_API_KEY", LEGACY_AUTH_TOKEN: "CURRENT_AUTH_TOKEN" };\n'));
  it('fires: a real key in the same slot', () => fires(`const c = { apiKey: "${REAL_KEY}" };\n`));
  it('fires: a real-looking upper-case value in a plain key slot', () => fires('const API_KEY = "SOME_REAL_LOOKING_KEY";\n'));
  it('quiet: a name slot, or a name the file reads', async () => {
    await quiet('const c = { keyName: "SOME_REAL_LOOKING_KEY", apiKeyEnv: "VENDOR_SECRET_X" };\n');
    await quiet('const API_KEY = "SOME_REAL_LOOKING_KEY";\nconst v = process.env.SOME_REAL_LOOKING_KEY;\n');
  });
  it('fires: an upper-case value that is key-shaped', () => fires('const c = { apiKey: "SK_LIVE_9F2B7C1D4E6A8B0C2D4E6F" };\n'));
});

describe('class b: prose describing a credential', () => {
  it('quiet: prose in a description slot, and a docs map keyed by env-var names', async () => {
    await quiet('const c = { install_description: "app installation token", description: "the token used for auth" };\n');
    await quiet([
      'const DOCS = {',
      "  CRON_SECRET: 'the scan queue is never drained and no commit status is ever posted',",
      "  SESSION_SECRET: 'every signed-in session is invalidated when this value changes',",
      "  WEBHOOK_TOKEN: 'inbound events are rejected unless they carry this shared value',",
      '};', ''].join('\n'));
  });
  it('quiet: an error-code to message table (three capitalised sentences)', () => quiet([
    'const MSG = {',
    "  bad_password: 'That password is not correct.',",
    "  throttled: 'Too many attempts. Wait a minute and try again.',",
    "  unauthorized: 'Not signed in as admin. Sign in first.',",
    '};', ''].join('\n')));
  it('fires: the same sentence alone in a credential slot, and a lone env-keyed entry', async () => {
    await fires('const c = { install_token: "app installation token" };\n');
    await fires("const c = { bad_password: 'That password is not correct.' };\n");
    await fires([
      'const DOCS = {',
      "  CRON_SECRET: 'the scan queue is never drained and no commit status is ever posted',",
      '};', ''].join('\n'));
  });
  it('quiet: a REASON_* / message-led constant holds words for people', () =>
    quiet("const REASON_NO_API_KEY = 'no platform API key';\n"));
  it('fires: passphrases with stopwords in credential slots', async () => {
    for (const line of [
      'const password = "my secret garden";', 'const token = "is this real";', 'const apiKey = "my api key";',
      'const o = { DB_PASSWORD: "the quick brown fox" };', 'const o = { secret: "key to the kingdom" };',
      'const password = "the password is hunter two";', 'const dbPassword = "river of golden sunshine";',
      'const secret = "tiger in my garden";',
    ]) await fires(line + '\n', line);
  });
  it('fires: a value with digits among words is key-shaped', () => fires(`const c = { install_token: "${REAL_KEY}" };\n`));
  it('quiet: prose in a description or label slot', () =>
    quiet('const c = { description: "summer sunshine river", label: "blue monkey dance" };\n'));
  it('fires: a diceware passphrase in a credential slot', async () => {
    await fires('const secret = "blue monkey dance";\n');
    await fires('const token = "alpha bravo charlie";\n');
    await fires('const o = { password: "correct horse battery staple" };\n');
    await fires('const o = { DB_PASSWORD: "summer sunshine river" };\n');
  });
  it('fires: an unquoted multi-word dotenv value', async () => {
    assert.ok((await scan('ADMIN_PASSWORD=orbit cactus lantern velvet\n', 'config.env')).all.length >= 1);
    assert.ok((await scan('DB_PASSWORD=summer sunshine river\n', 'config.env')).all.length >= 1);
  });
  it('fires: an unquoted passphrase with stopwords', async () => {
    assert.ok((await scan('ADMIN_PASSWORD=never gonna give\n', 'config.env')).all.length >= 1);
  });
  it('classifier: one word and digit-bearing text are not prose', () => {
    assert.strictEqual(shape.isProseValue('installation'), false);
    assert.strictEqual(shape.isProseValue('hunter2 hunter3'), false);
    assert.strictEqual(shape.isProseValue('app installation token'), true);
  });
});

describe('structure, not words: a text template', () => {
  it('quiet: an SQL template with a format placeholder', () =>
    quiet("set_password = 'ALTER USER %(user)s IDENTIFIED BY \"%(password)s\"'\n".replace('set_password', 'const setPassword').replace(/^/, '')));
  it('fires: the same words with no placeholder', () => fires('const setPassword = "alter user bob identified by hunter";\n'));
});

describe('a short brand word in a token slot', () => {
  it("quiet: const UA_TOKEN = 'GateTest'", () => quiet("const UA_TOKEN = 'GateTest';\n"));
  it('fires: a provider-prefixed token, a mixed-case run, digits, symbols', async () => {
    await fires(`const API_TOKEN = 'gtk_${REAL_KEY}';\n`);
    await fires("const API_TOKEN = 'kQzXpLmRtV';\n");
    await fires("const TOKEN = 'hunter22';\n");
    await fires("const DB_PASSWORD = 'Summer2024!';\n");
  });
  it('quiet: identity slots (USER_AGENT_TOKEN, PRODUCT_KEY); fires: a bare API_KEY / AUTH_TOKEN with the same shape', async () => {
    await quiet("const USER_AGENT_TOKEN = 'GateTest';\nconst PRODUCT_KEY = 'Fabrikam';\n");
    await fires("const api_key = 'Kjhgfdsapo';\n");
    await fires("const API_KEY = 'GateTest';\n");
    await fires("const AUTH_TOKEN = 'Fabrikam';\n");
  });
  it('fires: the same word in a password or secret slot, and a weak-password word in a token slot', async () => {
    await fires("const UA_PASSWORD = 'GateTest';\n");
    await fires("const UA_SECRET = 'GateTest';\n");
    await fires("const API_TOKEN = 'sunshine';\n");
  });
  it("hunter2 (7 chars) is under the 8-character floor of both rules, as on main: documented, not exempted by this change", async () => {
    assert.deepStrictEqual((await scan("const TOKEN = 'hunter2';\n")).all, []);
  });
});

describe('class c: a role label in an env slot', () => {
  it('quiet: the slot\'s own role word, lower case; fires: any other weak literal or case', async () => {
    await quiet('const env = { POSTGRES_PASSWORD: "password", SERVICE_TOKEN: "token" };\n');
    await fires("const SECRET_TOKEN = 'Password';\n");
    await fires("const SECRET_TOKEN = 'password';\n");
    await fires('const env = { POSTGRES_PASSWORD: "PASSWORD" };\n');
    await fires('const env = { API_TOKEN: "secretxx" };\n');
  });
  it('quiet: POSTGRES_PASSWORD: "password"', () => quiet('const env = { POSTGRES_PASSWORD: "password" };\n'));
  it('fires: a lower-case account field keeps its weak-default finding', async () => {
    const r = await scan("const u = {\n  password: 'password',\n};\n");
    assert.ok(r.secrets.length >= 1);
  });
  it('fires: the same env slot with a real password', () => fires(`const env = { POSTGRES_PASSWORD: "${REAL_PW}" };\n`));
});

describe('class d: a dunder sentinel', () => {
  it('quiet: "__app_secret_undecryptable__"', () => quiet('const SENT_TOKEN = "__app_secret_undecryptable__";\n'));
  it('fires: a leading-underscore real key is not a sentinel', () => fires(`const SENT_TOKEN = "__${REAL_KEY}";\n`));
});

describe('class e: the tail of a string literal', () => {
  it('quiet: indexOf(\'csrf_token=\') then another string', () =>
    quiet("const i = cookie.indexOf('csrf_token=') > -1 ? 'present now' : 'absent here';\n"));
  it('fires: an apostrophe earlier on the line does not hide a real assignment', () =>
    fires(`const m = "it's"; const token = '${REAL_KEY}';\n`));
  it('the guard is what quiets it (control)', async () => {
    const proto = SecretsModule.prototype;
    const real = proto._valueQuoteClosesString;
    proto._valueQuoteClosesString = () => false;
    try {
      const r = await scan("const i = cookie.indexOf('csrf_token=') > -1 ? 'present now' : 'absent here';\n");
      assert.ok(r.secrets.length >= 1, 'without the guard the line is reported');
    } finally {
      proto._valueQuoteClosesString = real;
    }
  });
});

describe('class f: placeholders, including HTML-escaped', () => {
  it('quiet: user:<password>@host', () => quiet('const u = "postgres://user:<password>@host/db";\n'));
  it('quiet: user:&lt;password&gt;@host inside an HTML string', () =>
    quiet('const u = "<code>postgres://user:&lt;password&gt;@db.internal/app</code>";\n'));
  it('fires: a real password in the same shape', () =>
    fires(`const u = "<code>postgres://user:${REAL_PW}@db.prod-host.net/app</code>";\n`));
});

describe('class g: hosts on the reserved .invalid TLD', () => {
  it('quiet: a fixture URL on .invalid', () => quiet(`const u = "postgres://app:${REAL_PW}@db.fixture.invalid/app";\n`));
  it('fires: the same credential on a routable host', () => fires(`const u = "postgres://app:${REAL_PW}@db.prod-host.net/app";\n`));
  it('fires: ".invalid" as a path segment is not the host', () =>
    fires(`const u = "postgres://app:${REAL_PW}@db.prod-host.net/x.invalid";\n`));
});

describe('class h: negative-probe tokens', () => {
  it('quiet: token: "glcr_garbage"', () => quiet('const t = { token: "glcr_garbage" };\n'));
  it('fires: a real-looking password with an incidental probe-ish word', () => fires('const password = "prod-revoked-pass";\n'));
  it('fires: a prefixed token that is not a probe word', () => fires(`const t = { token: "glcr_${REAL_PW}" };\n`));
});

describe('recall controls', () => {
  it('a high-entropy key under a "key" name', () => fires(`const API_KEY = "${REAL_KEY}";\n`));
  it('a real connection-string password', () => fires(`const u = "postgres://u:${REAL_PW}@db.prod-host.net/db";\n`));
  it('a provider-prefixed token', () => fires(`const g = "${GITHUB_PAT}";\n`));
  it('a real password under a *_PASSWORD name', () => fires(`const DB_PASSWORD = "${REAL_PW}";\n`));
});

describe('VENDOR_SHAPED_TYPES export', () => {
  it('is exported, non-empty, and holds live vendor types but not the name-keyed ones', () => {
    const t = SecretsModule.VENDOR_SHAPED_TYPES;
    assert.ok(t instanceof Set && t.size > 0);
    assert.ok(t.has('AWS Access Key ID'));
    assert.ok(!t.has('Token'));
  });
});

describe('one detector per line', () => {
  const both = `const API_KEY = "${REAL_KEY}";\nconst g = "${GITHUB_PAT}";\n`;
  it('in a named suite a line security:secret reports is not reported again as `secrets`', async () => {
    const r = await scan(both, 'src/a.ts', 'standard');
    assert.deepStrictEqual(r.security, [1, 2], 'security:secret keeps its per-line findings');
    assert.deepStrictEqual(r.secrets, [], 'secrets leaves them to it');
  });
  it('control: run alone, `secrets` still reports the same lines (no recall lost)', async () => {
    const r = await scan(both);
    assert.deepStrictEqual(r.security, [1, 2]);
    assert.ok(r.secrets.length >= 1);
  });
  it('control: a suite without security keeps `secrets` whole', async () => {
    const r = await scan(both, 'src/a.ts', 'quick');
    assert.ok(r.secrets.length >= 1);
  });
  it('control: a line only `secrets` detects is still reported in a named suite', async () => {
    // security:secret skips test-named paths; `secrets` scores them (info/warn) but sees them.
    const r = await scan(`const API_KEY = "${REAL_KEY}";\n`, 'src/helpers/fixtures.ts', 'standard');
    assert.ok(r.all.length >= 1);
  });
});
