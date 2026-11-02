'use strict';

// =============================================================================
// ADR-009: the own-box bootstrap, its preflight and its units. A box cannot be
// ordered inside a test, so this pins what can be pinned: syntax, the required
// steps, the properties Craig set (no IP literal in git, no secret printed,
// loopback only, one front door), and the preflight run for real against
// planted env files, with a control for each rule.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');
const { RESERVED } = require('../website/app/lib/secrets/reserved');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const SCRIPTS = [
  'scripts/new-box/bootstrap.sh',
  'scripts/new-box/env-preflight.sh',
  'scripts/new-box/db-fingerprint.sh',
  'scripts/gatetest-db-backup.sh',
];
const OWN = [
  ...SCRIPTS,
  'infra/caddy/Caddyfile',
  'infra/systemd/gatetest-web.service',
  'infra/systemd/gatetest-db-backup.service',
  'infra/systemd/gatetest-db-backup.timer',
  'infra/systemd/gatetest-db-verify.service',
  'infra/systemd/gatetest-db-verify.timer',
  'infra/systemd/gatetest-tick.service.d-10-own-box.conf',
  'infra/systemd/gatetest-watches.service.d-10-own-box.conf',
  'infra/systemd/gatetest-pull-deploy.service.d-10-own-box.conf',
  'infra/systemd/gatetest-secrets-apply.service.d-10-own-box.conf',
  'docs/plans/ADR-009-own-box-own-database.md',
];

describe('own-box scripts: syntax', () => {
  for (const rel of SCRIPTS) {
    it(`${rel} passes bash -n`, () => {
      const r = spawnSync('bash', ['-n', path.join(ROOT, rel)], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
    });
  }
});

describe('bootstrap.sh: required steps', () => {
  const b = read('scripts/new-box/bootstrap.sh');
  it('is root-only, Ubuntu 24.04-only and idempotent-minded', () => {
    assert.match(b, /id -u\)" -eq 0/);
    assert.match(b, /VERSION_ID:-}" = "24\.04"/);
    assert.match(b, /set -euo pipefail/);
  });
  it('pins Node and checks the tarball against the pinned and the published sha256', () => {
    assert.match(b, /NODE_VERSION="\d+\.\d+\.\d+"/);
    assert.match(b, /NODE_SHA256_X64="[0-9a-f]{64}"/);
    assert.match(b, /NODE_SHA256_ARM64="[0-9a-f]{64}"/);
    assert.match(b, /SHASUMS256\.txt/);
    assert.match(b, /nodejs\.org\/dist/);
  });
  it('the pinned Node satisfies website/package.json engines.node', () => {
    const floor = JSON.parse(read('website/package.json')).engines.node.match(/(\d+)\.(\d+)\.(\d+)/).slice(1).map(Number);
    const pin = read('scripts/new-box/bootstrap.sh').match(/NODE_VERSION="(\d+)\.(\d+)\.(\d+)"/).slice(1).map(Number);
    const ge = pin[0] > floor[0] || (pin[0] === floor[0] && (pin[1] > floor[1] || (pin[1] === floor[1] && pin[2] >= floor[2])));
    assert.ok(ge, `pinned ${pin.join('.')} below engines floor ${floor.join('.')}`);
  });
  it('opens exactly 22, 80, 443 and denies the rest', () => {
    assert.match(b, /ufw default deny incoming/);
    const allowed = [...b.matchAll(/ufw allow (\S+)/g)].map((m) => m[1]).sort();
    assert.deepEqual(allowed, ['22/tcp', '443/tcp', '80/tcp']);
  });
  it('keeps Postgres on loopback and installs no Redis', () => {
    assert.match(b, /listen_addresses = '127\.0\.0\.1'/);
    assert.doesNotMatch(b, /apt-get install[^\n]*redis/);
    assert.doesNotMatch(b, /0\.0\.0\.0/);
  });
  it('uses Caddy from its official repo, the Gluecron origin and the existing installers', () => {
    assert.match(b, /dl\.cloudsmith\.io\/public\/caddy/);
    assert.match(b, /gluecron\.com\/ccantynz\/gatetest\.git/);
    assert.match(b, /scripts\/deploy\/install-pull-deploy\.sh/);
    assert.match(b, /scripts\/deploy\/install-secrets\.sh/);
    assert.match(b, /env-preflight\.sh/);
    assert.doesNotMatch(b, /github\.com/);
  });
  it('does not start the app, Caddy or the deploy timer before preflight and DNS', () => {
    assert.match(b, /systemctl stop caddy/);
    assert.doesNotMatch(b, /systemctl (enable --now|start) gatetest-web/);
    assert.match(b, /systemctl disable --now gatetest-pull-deploy\.timer/);
  });
  it('refuses to switch off password SSH when no key is installed', () => {
    assert.match(b, /authorized_keys is empty/);
  });
});

describe('no IP literal and no printed secret (Craig: never commit a box IP)', () => {
  const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  for (const rel of OWN) {
    it(`${rel} carries no address other than loopback`, () => {
      const hits = (read(rel).match(IPV4) || []).filter((ip) => ip !== '127.0.0.1');
      assert.deepEqual(hits, []);
    });
  }
  it('control: the detector flags a planted address', () => {
    assert.deepEqual('connect 203.0.113.9 now'.match(IPV4), ['203.0.113.9']);
  });
  it('a generated password or token only ever goes to a pipe or a file, never to stdout', () => {
    const lines = read('scripts/new-box/bootstrap.sh').split('\n');
    const secretLines = lines.filter((l) => /\$\{?(pgpass|token)\b/.test(l) && /\b(echo|printf)\b/.test(l));
    assert.ok(secretLines.length >= 3, 'expected the secret-bearing lines to exist');
    for (const l of secretLines) assert.match(l, /\|\s*sudo|>>?\s*"\$/, `secret line reaches stdout: ${l.trim()}`);
  });
  it('control: a line that would print the password is caught by the same rule', () => {
    const bad = 'echo "password is $pgpass"';
    assert.ok(/\$\{?(pgpass|token)\b/.test(bad) && /\b(echo|printf)\b/.test(bad) && !/\|\s*sudo|>>?\s*"\$/.test(bad));
  });
});

describe('units and front door', () => {
  it('the web unit binds loopback, with the vault file last', () => {
    const u = read('infra/systemd/gatetest-web.service');
    assert.match(u, /ExecStart=.*-H 127\.0\.0\.1/);
    const env = [...u.matchAll(/^EnvironmentFile=(.*)$/gm)].map((m) => m[1]);
    assert.match(env[env.length - 1], /platform\.env$/);
  });
  it('Caddy is the one public listener, proxies loopback and holds no domain literal', () => {
    const c = read('infra/caddy/Caddyfile');
    assert.match(c, /reverse_proxy 127\.0\.0\.1:3000/);
    assert.match(c, /\{\$SITE_HOST\}/);
    assert.doesNotMatch(c.replace(/^\s*#.*$/gm, ''), /gatetest\.(io|ai)/);
  });
  it('ticks and the deploy restart are redirected to loopback and in-place', () => {
    assert.match(read('infra/systemd/gatetest-tick.service.d-10-own-box.conf'), /GATETEST_TICK_BASE=http:\/\/127\.0\.0\.1:3000/);
    const d = read('infra/systemd/gatetest-pull-deploy.service.d-10-own-box.conf');
    assert.match(d, /PULL_DEPLOY_INPLACE=1/);
    assert.match(d, /GATETEST_WEB_HOST=127\.0\.0\.1/);
  });
  it('the backup timer and the drill timer exist and call the installed script', () => {
    assert.match(read('infra/systemd/gatetest-db-backup.service'), /ExecStart=\/usr\/local\/sbin\/gatetest-db-backup\.sh$/m);
    assert.match(read('infra/systemd/gatetest-db-verify.service'), /gatetest-db-backup\.sh --verify$/m);
    assert.match(read('infra/systemd/gatetest-db-backup.timer'), /OnCalendar=/);
  });
});

describe('env-preflight.sh, run for real', () => {
  const PREFLIGHT = path.join(ROOT, 'scripts/new-box/env-preflight.sh');
  const MARK = 'zz-planted-value-must-never-print-zz';
  const FULL = {
    DATABASE_URL: `postgresql://gatetest:${MARK}@127.0.0.1:5432/gatetest`,
    GATETEST_SECRETS_MASTER_KEY: `${MARK}${MARK}`,
    CRON_SECRET: MARK,
    SESSION_SECRET: MARK,
    GATETEST_ADMIN_PASSWORD: MARK,
    GATETEST_ADMIN_EMAILS: 'a@example.test',
  };
  function run(vars, mode = 0o600) {
    const dir = makeTempDir('gt-preflight-');
    const file = path.join(dir, '.env.local');
    fs.writeFileSync(file, Object.entries(vars).map(([k, v]) => `${k}=${v}\n`).join(''));
    fs.chmodSync(file, mode);
    const r = spawnSync('bash', [PREFLIGHT, file], { encoding: 'utf8', env: { PATH: process.env.PATH, GATETEST_APP_DIR: dir } });
    return { code: r.status, out: r.stdout + r.stderr };
  }

  it('every required name is a reserved (non-vault) name', () => {
    const src = read('scripts/new-box/env-preflight.sh');
    const names = [...src.matchAll(/^need (\w+)/gm)].map((m) => m[1]);
    assert.ok(names.length >= 5);
    // CRON_SECRET is the one name that is not reserved but must still live in
    // the env file: scripts/deploy/tick.sh reads it from website/.env.local.
    const FILE_ONLY = new Set(['CRON_SECRET']);
    for (const n of names) {
      assert.ok(FILE_ONLY.has(n) || Object.prototype.hasOwnProperty.call(RESERVED, n), `${n} could be stored in the vault, so it must not be a bootstrap requirement`);
    }
    assert.match(read('scripts/deploy/tick.sh'), /\.env\.local/);
  });
  it('a complete bootstrap set is ready and prints no value', () => {
    const r = run(FULL);
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /preflight: ready/);
    assert.match(r.out, /DATABASE_URL points at this box/);
    assert.ok(!r.out.includes(MARK));
  });
  it('control: each missing name is refused by name, never by value', () => {
    for (const name of Object.keys(FULL)) {
      const vars = { ...FULL };
      delete vars[name];
      if (name === 'GATETEST_ADMIN_EMAILS') delete vars.GATETEST_ADMIN_USERNAMES;
      const r = run(vars);
      assert.equal(r.code, 1, `${name} missing should fail`);
      assert.ok(!r.out.includes(MARK), 'a value leaked');
      assert.match(r.out, name === 'GATETEST_ADMIN_EMAILS' ? /GATETEST_ADMIN_USERNAMES or GATETEST_ADMIN_EMAILS missing/ : new RegExp(`FAIL  ${name} missing`));
    }
  });
  it('control: a world-readable env file is refused', () => {
    const r = run(FULL, 0o644);
    assert.equal(r.code, 1);
    assert.match(r.out, /must be 600/);
  });
  it('an external database URL passes with a note that it is not the own database', () => {
    const r = run({ ...FULL, DATABASE_URL: `postgresql://u:${MARK}@db.example.test:5432/x` });
    assert.equal(r.code, 0, r.out);
    assert.match(r.out, /note  DATABASE_URL is not loopback/);
  });
});
