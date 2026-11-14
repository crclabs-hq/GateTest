// =============================================================================
// rules-deploy-no-secret-echo.test.js — a finding never carries a secret
//
// Zero-trust invariant: a finding names the file and the line NUMBER (and, where
// safe, a clean KEY name), never any part of a value or of a line that has no
// key. envIntegrity's malformed-line message once printed the first 40 characters
// of the offending line; a bare `sk_live_...` line or the body of an unquoted
// private key went to the console, the JSON report and PR comments.
//
// This plants secret-shaped text in every place the six modules read, runs them,
// and asserts that no 8-character window of any secret appears anywhere in any
// check (name, message, fix, line).
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const MODULES = {
  envIntegrity: require('../src/modules/env-integrity'),
  systemd: require('../src/modules/systemd'),
  rollbackHonesty: require('../src/modules/rollback-honesty'),
  deployContract: require('../src/modules/deploy-contract'),
  deployScriptValidator: require('../src/modules/deploy-script-validator'),
  ciParamValidator: require('../src/modules/ci-param-validator'),
};

// Unlikely-to-collide secret shapes, one per place they might leak from.
const S = {
  bareLine: 'sk_live_Zx9qLm3Vb7Kd2Rt8Nw5Yp',
  pemBody: 'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC7Vq9ZpLm3Xb',
  pemPad: 'Qr7TnV2kLp8Wd4Hs6Jz1Ma0Bc5Ex3Yu9==',
  quoted: 'ghp_Tn4Vq8Lm2Kd7Rx5Zb9Wp3Jc6Hs1Yu',
  badKey: 'Hj8Rk2Vn5Tq9Wm4Lp7Zd3Bx6Cs1Ey0Fu=',
  bearer: 'Bearer-Fk3Ml8Qp2Vt6Xn9Zr4Wd7Jb1Hc5Ys',
  urlUser: 'deployuser-Mq4Vk8Tn2Lp7',
  urlPass: 'Pw-Zr9Xt3Qm6Vk1Lb5Nd8',
  urlToken: 'tok-Wd2Hs7Jc4Yu9Fk6Mn3Rq',
  dbPass: 'Db-Lp5Zv8Kt2Qx7Mn4Wr1Jb',
  envInUnit: 'Un-Vt6Qm9Zk3Lp8Xr2Nd5Wb',
  dockerCred: 'Rg-Ys4Hc8Jn2Fk7Tq3Mv6',
};

function windows(secret, n = 8) {
  const out = [];
  for (let i = 0; i + n <= secret.length; i++) out.push(secret.slice(i, i + n));
  return out;
}

async function runAll(files) {
  const tmp = makeTempDir('gt-rules-nosecret-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const all = [];
  for (const Mod of Object.values(MODULES)) {
    const checks = [];
    const r = { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
    await new Mod().run(r, { projectRoot: tmp });
    all.push(...checks);
  }
  return all;
}

const FILES = {
  '.env.example': [
    S.bareLine,
    'KEY_ONE=1',
    'KEY_ONE=2',
    `PRIVATE_KEY="-----BEGIN PRIVATE KEY-----`,
    S.pemBody,
    `${S.pemPad}`,
    '-----END PRIVATE KEY-----"',
    `TOKEN="${S.quoted}`,
    S.pemBody,
    `${S.badKey}${S.quoted}`,
    '',
  ].join('\n'),
  'scripts/deploy.sh': [
    '#!/bin/bash',
    `curl -fsS -H "Authorization: ${S.bearer}" "https://${S.urlUser}:${S.urlPass}@host.example/health?token=${S.urlToken}" || echo "rolled back"`,
    `psql postgres://app:${S.dbPass}@db.example/app < dump.sql`,
    `if ! curl -fsS "https://${S.urlUser}:${S.urlPass}@host.example/health?token=${S.urlToken}"; then`,
    `  echo "rolled back"`,
    `  psql postgres://app:${S.dbPass}@db.example/app < dump.sql`,
    `  curl -fsS "https://${S.urlUser}:${S.urlPass}@host.example/health?token=${S.urlToken}"`,
    'fi',
    '',
  ].join('\n'),
  '.github/workflows/ci.yml': [
    'jobs:', '  b:', '    steps:',
    `      - uses: docker://${S.urlUser}:${S.dockerCred}@registry.example/img:1`,
    '      - uses: actions/setup-node@v4', '        with:', `          node-versoin: ${S.quoted}`, '',
  ].join('\n'),
  'infra/app.service': [
    '[Unit]', 'Description=x', '', '[Service]', 'User=root',
    `Environment=API_KEY=${S.envInUnit}`,
    `ExecStart=/usr/bin/node /opt/app/server.js --port 3000 --token ${S.envInUnit}`,
    '', '[Install]', 'WantedBy=multi-user.target', '',
  ].join('\n'),
};

describe('no finding carries a secret-shaped value', () => {
  test('positive control: the planted files do produce findings from every secret-bearing rule', async () => {
    const names = (await runAll(FILES)).filter(c => !c.passed).map(c => c.name);
    for (const prefix of ['env-malformed-line:', 'env-duplicate-key:', 'env-unpaired-quote:', 'rollback:', 'systemd:runs-as-root:', 'ci-param-validator:unknown-input:']) {
      assert(names.some(n => n.startsWith(prefix)), `expected a finding starting ${prefix}; got ${names.join(', ')}`);
    }
  });

  test('no 8-character window of any planted secret appears in any check', async () => {
    const dump = JSON.stringify(await runAll(FILES));
    for (const [name, secret] of Object.entries(S)) {
      for (const w of windows(secret)) {
        assert(!dump.includes(w), `secret "${name}" leaked as "${w}"`);
      }
    }
  });

  test('an external action reference with credentials is listed without them', async () => {
    const checks = await runAll({
      '.github/workflows/b.yml': `jobs:\n  b:\n    steps:\n      - uses: docker://${S.urlUser}:${S.dockerCred}@registry.example/img:1\n`,
    });
    const nc = checks.find(c => c.notChecked === true && c.name.startsWith('ciParamValidator'));
    assert(nc, 'the not-checked check is emitted');
    assert.match(nc.message, /registry\.example\/img:1/);
    const dump = JSON.stringify(checks);
    for (const w of [...windows(S.dockerCred), ...windows(S.urlUser)]) assert(!dump.includes(w), `leaked "${w}"`);
  });

  test('a bare secret line is reported by line number only', async () => {
    const checks = await runAll({ '.env.example': `${S.bareLine}\nA=1\n` });
    const f = checks.find(c => c.name === 'env-malformed-line:.env.example:1');
    assert(f, 'the malformed line is still found');
    assert.doesNotMatch(f.fix, /sk_live|Zx9q/);
  });
});
