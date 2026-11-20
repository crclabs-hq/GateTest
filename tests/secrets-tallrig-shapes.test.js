'use strict';

// =============================================================================
// secrets / security:secret — the false-positive shapes measured on Tallrig
// =============================================================================
// A scan of the Tallrig repo (2026-11-21, a codebase we did not write) put 22
// error-level `secrets` / `security:secret` findings on lines that
// authenticate nothing. Each shape below is a faithful reduction of a real
// line (path in the title), with its firing twin: the nearest real-credential
// line, which must stay loud. Both rules share their judgement in
// src/core/secret-value-shape.js, so every FP case is run through both.
//
//   a  a table mapping slots to the env-var NAMES they live under
//   b  a label table: env-var name -> a sentence saying what it is for
//   c  an error-message table: code name -> a sentence
//   d  masking templates in connection strings: `:***@`, `:REDACTED@`, `[redacted]`
//   e  fixture values that declare themselves: counting runs, credential words,
//      `test-...` labels; a reviewed line marked `// secrets-ok`
//   f  the engine's own placeholder shape (`change-me`) and a JSON-escaped ellipsis
//   g  a command quoted inside a long JSON sentence (a ledger note)
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { makeTempDir } = require('./helpers/tmp-dir');
const SecretsModule = require('../src/modules/secrets');
const SecurityModule = require('../src/modules/security');

// Assembled at run time: this file holds no key-shaped literal of its own.
const REAL_KEY = ['Zq8vK2mR', 't9Lx4PnW', '7sYb'].join('');
const REAL_PW = ['Zq8vK2mR', 't9Lx'].join('');

const makeResult = () => ({ checks: [], addCheck(name, passed, d = {}) { this.checks.push({ name, passed, ...d }); } });

/** Every failing secret check either module reports for one file, as `module@line:severity`. */
async function scan(rel, body) {
  const dir = makeTempDir('gt-tallrig-shapes-');
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), body);
  const out = [];
  for (const Mod of [SecretsModule, SecurityModule]) {
    const r = makeResult();
    await new Mod().run(r, { projectRoot: dir });
    for (const c of r.checks) {
      if (c.passed || c.severity === 'info' || !c.file) continue;
      if (!/^(secrets:(?!documented|commented|history)|security:secret:)/.test(c.name)) continue;
      const lines = Array.isArray(c.details) && c.details.length ? c.details.map((d) => d.line) : [c.line];
      for (const line of lines) out.push(`${c.name.startsWith('secrets') ? 'secrets' : 'security'}@${line}:${c.severity || 'error'}`);
    }
  }
  return out;
}

const quiet = async (rel, body, why) => assert.deepEqual(await scan(rel, body), [], why || `${rel} must stay quiet`);
const fires = async (rel, body, line, why) => {
  const got = await scan(rel, body);
  assert.ok(got.some((g) => new RegExp(`@${line}:`).test(g) && !/warning/.test(g)), `${why || rel}: line ${line} must fire, got ${JSON.stringify(got)}`);
};

describe('a: a table of slot -> env-var name', () => {
  const TABLE = [
    'export const JARVIS_LINK_STORE_KEYS = {',
    '  baseUrl: "JARVIS_WATCH_URL",',
    '  bearer: "JARVIS_WATCH_TOKEN",',
    '  pinnedAddress: "JARVIS_WATCH_PIN_IP",',
    '} as const;',
    '',
  ].join('\n');
  it('quiet: tallrig apps/api/src/lib/jarvis-link.ts:76', () => quiet('apps/api/src/lib/jarvis-link.ts', TABLE));
  it('quiet: tallrig apps/api/src/lib/web-push/keys.ts:25-26', () => quiet('apps/api/src/lib/web-push/keys.ts',
    'export const VAPID_PUBLIC_SECRET = "VAPID_PUBLIC_KEY";\nexport const VAPID_PRIVATE_SECRET = "VAPID_PRIVATE_KEY";\n'));
  it('fires: a real key beside the table', () => fires('apps/api/src/lib/jarvis-link.ts',
    `${TABLE}export const x = {\n  baseUrl: "JARVIS_WATCH_URL",\n  bearer: "${REAL_KEY}",\n};\n`, 8));
  it('fires: ONE upper-case value in a key slot is a credential-shaped literal', () => fires('src/a.ts',
    'const API_KEY = "SOME_REAL_LOOKING_KEY";\n', 1));
});

describe('b: a label table, env-var name -> sentence', () => {
  it('quiet: tallrig apps/web-v3/.../platform-secrets.logic.ts:827', () => quiet('apps/web/src/platform-secrets.logic.ts', [
    'const DEPLOY_CREDENTIAL_KEYS: Readonly<Record<string, string>> = {',
    '  GITHUB_TOKEN: "clone your private GitHub repos",',
    '  GLUECRON_TOKEN: "clone your private Merjax repos",',
    '};', ''].join('\n')));
  it('fires: a lone passphrase in a secret slot', () => fires('src/a.ts',
    'const P = {\n  DB_PASSWORD: "correct horse battery staple",\n};\n', 2));
});

describe('c: an error-message table, code name -> sentence', () => {
  const ENTRIES = [
    '  InvalidPartOrder:',
    '    "The list of parts was not in ascending order. Parts must be ordered by part number.",',
    '  InvalidRange: "The requested range is not satisfiable",',
    '  InvalidRequest: "Invalid Request",',
    '  InvalidToken: "The provided token is malformed or otherwise invalid.",',
    '  InvalidURI: "Couldn\'t parse the specified URI.",',
    '  KeyTooLongError: "Your key is too long",',
  ];
  it('quiet: tallrig services/object-storage/src/s3/errors.ts:79', () => quiet('services/o/src/s3/errors.ts',
    `export const S3_ERRORS = {\n${ENTRIES.join('\n')}\n};\n`));
  it('fires: a real password inside the same table', () => fires('services/o/src/s3/errors.ts',
    `export const S3_ERRORS = {\n${ENTRIES.join('\n')}\n  password: "${REAL_KEY}",\n};\n`, ENTRIES.length + 2));
});

describe('d: masking templates in connection strings', () => {
  it('quiet: tallrig managed-db-retention.ts:147 (`postgres://[redacted]`)', () => quiet('apps/api/src/onboarding/managed-db-retention.ts',
    'export function r(raw: string) {\n  return raw.replace(/postgres(ql)?:\\/\\/\\S+/gi, "postgres://[redacted]").slice(0, 500);\n}\n'));
  it('quiet: tallrig external-database.ts:209 (`:***@`)', () => quiet('apps/api/src/lib/external-database.ts',
    'export function m(p: any, host: string) {\n  return `postgres://${encodeURIComponent(p.user)}:***@${host}:${p.port}/${encodeURIComponent(p.database)}`;\n}\n'));
  it('quiet: tallrig neon-provisioning.ts:672 (`:REDACTED@<host>`)', () => quiet('packages/db/src/neon-provisioning.ts',
    'export function m(roleN: string, projectId: string) {\n  return `postgresql://${roleN}:REDACTED@<host>:6432/${projectId}`;\n}\n'));
  it('fires: a real password, a real password beside a masked host, a password that merely starts with a mask word', async () => {
    await fires('src/a.ts', `export const u = 'postgres://app:${REAL_PW}@db.internal:5432/x';\n`, 1);
    await fires('src/b.ts', `export const u = 'postgres://app:${REAL_PW}@[redacted]/x';\n`, 1);
    await fires('src/c.ts', `export const u = 'postgres://app:redacted${REAL_PW}@db.internal/x';\n`, 1);
    await fires('src/d.ts', `export const u = "postgres://fleetuser:" + "${REAL_PW}" + "@db.internal/x";\n`, 1);
  });
});

describe('e: fixture values that declare themselves', () => {
  it('quiet: tallrig domains/portfolio/fixtures/fakes.ts:30', () => quiet('apps/api/src/domains/portfolio/fixtures/fakes.ts',
    'export const FAKE_API_KEY = "SECRET-KEY-VALUE-9f3a";\n'));
  it('quiet: tallrig automation/self-test/enterprise-kit.ts:627', () => quiet('apps/api/src/automation/self-test/enterprise-kit.ts',
    'export const k = {\n    challengeToken: "selftest-fixture-no-dns",\n};\n'));
  it('quiet: tallrig mock-fleet/test-helpers.ts:107,110 (a counting run, a URL spelled from pieces)', () => quiet('apps/api/src/automation/mock-fleet/test-helpers.ts', [
    'export const a = {',
    '    token: "sess-0123456789abcdefSESSION",',
    '    connectionString: "postgres://fleetuser:" + "pw-secret-" + "x9" + "@127.0.0.1:5432/mockfleet",',
    '};', ''].join('\n')));
  it('quiet: tallrig services/sms/src/test-helpers.ts:82 (a test-data label, and a reviewed line)', async () => {
    await quiet('services/sms/src/test-helpers.ts', 'export function f() {\n  const bearerToken = "test-bearer";\n  return bearerToken;\n}\n');
    await quiet('services/sms/src/other.ts', `const k = { token: "${REAL_KEY}" }; // secrets-ok - reviewed fixture\n`, 'the one reviewed-line marker holds for both rules');
  });
  it('fires: the same line without the marker, a value with real entropy, a password that merely contains a test word', async () => {
    await fires('services/sms/src/other.ts', `const k = { token: "${REAL_KEY}" };\n`, 1);
    await fires('src/a.ts', `export const q = { token: "sess-${REAL_KEY}" };\n`, 1);
    await fires('src/b.ts', 'export const q = { password: "prod-revoked-pass" };\n', 1);
    await fires('src/e.ts', `export const q = { secret: "${'0123456789abcdef'.repeat(4)}" };\n`, 1, 'a 64-digit hex key that counts is still key-shaped');
    await fires('src/c.ts', `export const q = { challengeToken: "${REAL_KEY}-selftest" };\n`, 1);
  });
});

describe('f: placeholder shapes the one definition already knows', () => {
  it('quiet: tallrig packages/platform-secrets/src/crypto.ts:17 and bun-gateway/src/index.ts:27 (`change-me`)', async () => {
    await quiet('packages/platform-secrets/src/crypto.ts', 'export const PUBLIC_DEFAULT_SECRET = "vapron-default-key-change-me";\n');
    await quiet('services/bun-gateway/src/index.ts', 'const _DEFAULT_SECRET = "vapron-default-key-change-me";\n');
  });
  it('fires (security): a credential-shaped value that merely contains the word', async () => {
    const got = await scan('src/a.ts', `export const PUBLIC_DEFAULT_SECRET = "${REAL_KEY}-change-me-9";\n`);
    assert.ok(got.some((g) => g.startsWith('security@1:') && !/warning/.test(g)), JSON.stringify(got));
  });
});

describe('g: a command quoted inside a long JSON sentence', () => {
  const NOTE = 'Then run sed -i and grep -c to confirm: it prints 0 and the next hourly board has no row left.';
  it('quiet: tallrig infra/board/red-ledger.json:48', () => quiet('infra/board/red-ledger.json',
    `{\n  "action": "Craig, on the box, once the store holds the value used for X_READ_TOKEN: sed -i '/^X_READ_TOKEN=/d' /opt/app/.env. Proof: grep -c '^X_READ_TOKEN=' /opt/app/.env prints 0 and the board has no row. Then delete this entry (the ledger forbids entries for recovered cases)."\n}\n`));
  it('quiet: tallrig docs/audit/audit-journeys.json:2195 (a token excerpt ending in an escaped ellipsis)', () => quiet('docs/audit/audit-journeys.json',
    '{\n  "evidence": "poller.ts:259-276: the verdict is thrown away; project_domains.gatetest.io token = \'vapron-verify=5a79\\u2026\' (32 chars)."\n}\n'));
  it('fires: the same quote in a SHORT json string, and in a long one inside an agent file', async () => {
    await fires('src/data.json', `{\n  "cmd": "curl token = '${REAL_KEY}' now"\n}\n`, 2);
    await fires('.claude/notes.json', `{\n  "note": "${NOTE} token = '${REAL_KEY}' stays."\n}\n`, 2, 'agent files never take the prose exemption');
  });
});

describe('review findings: real passwords must not hide behind a shape', () => {
  it('N1: an env-name TABLE needs real env-name shape and a non-bare-credential slot', async () => {
    await fires('src/a.ts', 'export const T = {\n  baseUrl: "PROD_DB_URL",\n  password: "ZQ8VK2MR_T9LX4PNW",\n};\n', 3, 'digits inside letter runs are not an env name');
    await fires('src/b.ts', 'export const T = {\n  user: "PROD_DB_USER",\n  token: "PROD_DB_SECRET",\n};\n', 3, 'a bare token slot is never a name table row');
    await quiet('src/c.ts', 'export const T = {\n  baseUrl: "PROD_DB_URL",\n  bearer: "PROD_DB_TOKEN",\n};\n');
  });
  it('N2: a test-data label has short words; test- plus a long random lower-case run fires', async () => {
    await fires('src/a.ts', `export const q = { token: "test-${'qzxjkvwpmbhrtgdlsnfycaeuiozqxjkvw'}" };\n`, 1);
    await quiet('src/b.ts', 'export const q = { token: "test-bearer" };\n');
  });
  it('N3: an ellipsis hides a value only at its end, never in the middle', async () => {
    await fires('src/a.ts', `const c = { password: "${REAL_KEY.slice(0, 8)}\u2026${REAL_KEY.slice(8)}" };\n`, 1);
    await fires('src/b.json', `{\n  "note": "short",\n  "x": "password = '${REAL_KEY.slice(0, 8)}\\u2026${REAL_KEY.slice(8)}'"\n}\n`, 3);
    await quiet('src/c.ts', `const c = { password: "${REAL_KEY.slice(0, 8)}\u2026" };\n`, 'a value that ENDS in an ellipsis is an excerpt');
  });
  it('N1b: compound-slot rows of random upper-case words fire; real env-name rows stay quiet (side by side)', async () => {
    await fires('src/a.ts', 'const A = 1;\nconst STRIPE_SECRET_KEY = "QWRTPSDFGHJKLZXCVBNM_MQWRTPSDFGH";\nconst STRIPE_WEBHOOK_KEY = "PSDFGHJKLZXCVBNM_QWRTPSDFGH";\n', 2);
    await fires('src/b.ts', 'const c = {\n  authToken: "JKLZXCVBNMQWRTPSDF_GHJKLZXCV",\n  refreshToken: "PSDFGHJKLZXCVBNMQW_RTPSDFGHJ",\n};\n', 2);
    await fires('src/c.ts', 'const c = {\n  clientSecret: "QXZPKRTVBN_WLMHGFDSAC",\n  signingKey: "KQXZBVNMRT_PLWJHGFDS_TYUCEIOA",\n};\n', 2);
    await quiet('src/d.ts', 'export const K = {\n  baseUrl: "JARVIS_WATCH_URL",\n  bearer: "JARVIS_WATCH_TOKEN",\n  signingKey: "VAPID_PRIVATE_KEY",\n  s3: "S3_BUCKET_NAME",\n};\n');
    await quiet('src/e.ts', 'export const VAPID_PUBLIC_SECRET = "VAPID_PUBLIC_KEY";\nexport const VAPID_PRIVATE_SECRET = "VAPID_PRIVATE_KEY";\n');
  });
  it('N1c: a name the file itself reads as an env var is a name, even with unusual words', async () => {
    await quiet('src/a.ts', 'const v = process.env.QXZ_PKRTVBN_WLM;\nconst c = {\n  authToken: "QXZ_PKRTVBN_WLM",\n  refreshToken: "QXZ_PKRTVBN_WLM",\n};\n');
    await fires('src/b.ts', 'const c = {\n  authToken: "QXZ_PKRTVBN_WLM",\n  refreshToken: "QXZ_PKRTVBN_WLM",\n};\n', 2, 'the same rows with no read of that name');
  });
  it('N2b: test-/fake_/mock-/stub-/dummy- on random letters fires; real labels stay quiet (side by side)', async () => {
    await fires('src/a.ts', 'const password = "test-kqzvwjxmrtbn-plhgfdsazxcv-wqrtypsdfg-hjklzxcvbn";\n', 1);
    await fires('src/b.ts', 'const apiSecret = "fake_qxzmwrtpsdfg_hjklzxcvbnmq_wrtpsdfghjkl";\n', 1);
    await fires('src/c.ts', 'const authToken = "mock-xkqzpvbnmwrt-plhgfdsazxcv";\n', 1);
    await fires('src/d.ts', 'const adminPassword = "stub-qzxwcvbnmklj-hgfdsapoiuyt";\n', 1);
    // `dummy-...` is quiet for a different, older reason: a standalone `dummy` word is the engine's
    // own placeholder shape (src/core/env-placeholder.js), on main before this branch. Not widened here.
    await fires('src/e.ts', 'const secret_key = "fixture-ghjklzxcvbnm-qwrtpsdfghjk-zxcvbnmqwrtp";\n', 1);
    await quiet('src/f.ts', 'const a = { token: "test-bearer" };\nconst b = { token: "selftest-fixture-no-dns" };\nconst c = { password: "fake-password-value" };\n');
  });
  it('j: the long-JSON-string exemption never applies when the line key is a credential word', async () => {
    await fires('data/a.json', `{\n  "password": "Craig note one two three four five six seven eight nine ten: token = '${REAL_KEY}' end."\n}\n`, 2);
  });
});
