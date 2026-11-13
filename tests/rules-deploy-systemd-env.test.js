// =============================================================================
// rules-deploy-systemd-env.test.js — RULES-DEPLOY 6 (systemd, envIntegrity)
//
// systemd: `User=root`, or no User= on a network-facing service, was not
// flagged. envIntegrity: a file with a duplicate key, a malformed line and an
// unterminated quote produced ONE warning; each is now its own finding with its
// line.
//
// (cacheHeaders is not part of this change: an unmerged branch,
// origin/fix/audit-gate-false-pass, also edits src/modules/cache-headers.js.)
//
// Control pair (Doctrine 3): each line that fires sits beside the look-alike
// that stays quiet.
// =============================================================================

const { test, describe } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const Systemd = require('../src/modules/systemd');
const EnvIntegrity = require('../src/modules/env-integrity');

function makeResult() {
  const checks = [];
  return { checks, addCheck(n, passed, d = {}) { checks.push({ name: n, passed, ...d }); } };
}

async function scanWith(Mod, files) {
  const tmp = makeTempDir('gt-rules-sysenv-');
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const r = makeResult();
  await new Mod().run(r, { projectRoot: tmp });
  return r.checks.filter(c => !c.passed);
}

const unit = (service, install = 'WantedBy=multi-user.target') =>
  `[Unit]\nDescription=x\n\n[Service]\n${service}\nRestart=always\nStandardOutput=journal\n\n[Install]\n${install}\n`;
const rootFindings = (checks) => checks.filter(c => c.name.startsWith('systemd:runs-as-root:'));

describe('systemd: a service that runs as root is a warning', () => {
  test('fires: explicit User=root, and User=0', async () => {
    for (const user of ['User=root', 'User=0']) {
      const f = rootFindings(await scanWith(Systemd, { 'infra/app.service': unit(`${user}\nExecStart=/usr/bin/node /opt/app/server.js`) }));
      assert.strictEqual(f.length, 1, user);
      assert.strictEqual(f[0].severity, 'warning');
    }
  });

  test('fires: no User= on a network-facing service', async () => {
    for (const exec of ['ExecStart=/usr/bin/node /opt/app/server.js --port 3000', 'ExecStart=/usr/bin/node /opt/app/server.js\nEnvironment=PORT=3000']) {
      const f = rootFindings(await scanWith(Systemd, { 'infra/app.service': unit(exec) }));
      assert.strictEqual(f.length, 1, exec);
    }
  });

  test('quiet: a non-root User=, DynamicUser, a template user', async () => {
    for (const body of ['User=gatetest', 'DynamicUser=yes', 'User=%i', 'DynamicUser=true']) {
      const f = rootFindings(await scanWith(Systemd, { 'infra/app.service': unit(`${body}\nExecStart=/usr/bin/node /opt/app/server.js --port 3000`) }));
      assert.deepStrictEqual(f, [], body);
    }
  });

  test('quiet: no User= on a unit with no listener, a oneshot job, and a user unit', async () => {
    for (const [name, content] of Object.entries({
      worker: unit('ExecStart=/usr/bin/node /opt/app/worker.js'),
      oneshot: unit('Type=oneshot\nExecStart=/usr/bin/node /opt/app/backup.js --port 5432'),
      'oneshot as root': unit('Type=oneshot\nUser=root\nExecStart=/usr/bin/systemctl restart app'),
      user: unit('ExecStart=/usr/bin/node /opt/app/server.js --port 3000', 'WantedBy=default.target'),
    })) {
      assert.deepStrictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': content })), [], name);
    }
  });
});

describe('systemd: drop-ins beside the unit, and clients', () => {
  const LISTENER = unit('ExecStart=/usr/bin/node /opt/app/server.js --port 3000');
  test('quiet: a drop-in <unit>.d/*.conf supplies a non-root User= (no User= in the unit, and User=root in the unit)', async () => {
    const dropin = '[Service]\nUser=gatetest\n';
    assert.deepStrictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': LISTENER, 'infra/app.service.d/10-user.conf': dropin })), []);
    const rootUnit = unit('User=root\nExecStart=/usr/bin/node /opt/app/server.js --port 3000');
    assert.deepStrictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': rootUnit, 'infra/app.service.d/10-user.conf': dropin })), []);
  });

  test('fires: a drop-in with no User=, or one that sets User=root, leaves the finding', async () => {
    assert.strictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': LISTENER, 'infra/app.service.d/10-mem.conf': '[Service]\nMemoryMax=1G\n' })).length, 1);
    const asUser = unit('User=gatetest\nExecStart=/usr/bin/node /opt/app/server.js --port 3000');
    assert.strictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': asUser, 'infra/app.service.d/10-root.conf': '[Service]\nUser=root\n' })).length, 1);
  });

  test('quiet: a client naming a port (ExecStart=/usr/bin/curl http://127.0.0.1:3000/health) is not a listener; a server still fires', async () => {
    assert.deepStrictEqual(rootFindings(await scanWith(Systemd, { 'infra/probe.service': unit('ExecStart=/usr/bin/curl -fsS http://127.0.0.1:3000/health') })), []);
    assert.strictEqual(rootFindings(await scanWith(Systemd, { 'infra/app.service': LISTENER })).length, 1);
  });
});

describe('envIntegrity: a trailing comment after a closed quote is not an unterminated quote', () => {
  test('quiet: A="v" # comment, B=\'a=b\' # c, an escaped quote; fires: A="v # not closed', async () => {
    assert.deepStrictEqual(await scanWith(EnvIntegrity, { '.env.example': 'A="v" # comment\nB=\'a=b\' # c\nC="a \\" b" # esc\n' }), []);
    const f = await scanWith(EnvIntegrity, { '.env.example': 'A="v # not closed\nB=1\n' });
    assert.deepStrictEqual(f.map(c => c.name), ['env-unpaired-quote:.env.example:1']);
  });
});

describe('envIntegrity: each problem is its own finding with its line', () => {
  const FILE = 'A=1\nA=2\nthis line is not an assignment\nB="never closed\n';

  test('fires: duplicate key, malformed line and unterminated quote are three findings', async () => {
    const f = await scanWith(EnvIntegrity, { '.env.example': FILE });
    const by = (p) => f.filter(c => c.name.startsWith(p));
    assert.deepStrictEqual(by('env-duplicate-key:').map(c => c.name), ['env-duplicate-key:.env.example:2']);
    assert.deepStrictEqual(by('env-malformed-line:').map(c => c.name), ['env-malformed-line:.env.example:3']);
    assert.deepStrictEqual(by('env-unpaired-quote:').map(c => c.name), ['env-unpaired-quote:.env.example:4']);
    assert.match(by('env-duplicate-key:')[0].fix, /line 1/);
    assert.strictEqual(f.length, 3);
  });

  test('quiet: distinct keys, a commented duplicate, export prefix, same key in two files', async () => {
    const f = await scanWith(EnvIntegrity, {
      '.env.example': 'A=1\n# A=2\nexport B=2\nC="ok"\n\n# a comment\n',
      '.env.local': 'A=9\n',
    });
    assert.deepStrictEqual(f, []);
  });

  test('quiet: a multi-line quoted value (PEM) is one value, not a malformed line', async () => {
    const pem = 'KEY="-----BEGIN PRIVATE KEY-----\nMIIBVQIBADANBgkqhkiG9w0BAQEFAASC\nAT8wggE7AgEAAkEA\n-----END PRIVATE KEY-----"\nNEXT=1\n';
    assert.deepStrictEqual(await scanWith(EnvIntegrity, { '.env.example': pem }), []);
  });
});
