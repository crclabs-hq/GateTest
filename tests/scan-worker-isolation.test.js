// =============================================================================
// SCANNER ISOLATION: STRUCTURE AND CONTROLS (ADR-010)
// =============================================================================
// The kernel wall itself is proven on a real kernel by
// scripts/ops/scan-egress-docker-proof.sh; the queue behaviour by
// tests/heavy/scan-worker-real-postgres.test.js. This file pins what can be
// checked anywhere:
//   - the nftables file and the systemd unit each name EVERY required range, and
//     name the SAME set (one definition of "non-public", Doctrine #4);
//   - the unit has no EnvironmentFile and its Environment= holds no secret name;
//   - the worker refuses a polluted environment, refuses to start without the
//     wall, and says out loud when the flag is off (never a silent success);
//   - each check has a control: a planted defect that must be caught.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const lib = require('../website/app/lib/scan-worker-process.js');
const catalogue = require('../website/app/lib/env-catalogue.js');
const reserved = require('../website/app/lib/secrets/reserved.js');

// The one list of what a scanned host must never be able to reach.
const REQUIRED_V4 = ['0.0.0.0/8', '10.0.0.0/8', '100.64.0.0/10', '127.0.0.0/8', '169.254.0.0/16', '172.16.0.0/12', '192.168.0.0/16', '224.0.0.0/4', '240.0.0.0/4'];
const REQUIRED_V6 = ['::1/128', 'fc00::/7', 'fe80::/10', '::ffff:0:0/96', '64:ff9b::/96'];
const KEYWORDS = { localhost: ['127.0.0.0/8', '::1/128'], 'link-local': ['169.254.0.0/16', 'fe80::/10'], multicast: ['224.0.0.0/4', 'ff00::/8'] };

const NFT = 'infra/nftables/gatetest-scan-egress.nft';
const UNIT = 'infra/systemd/gatetest-scan-worker.service';
const PREPARE = 'infra/systemd/gatetest-scan-prepare.service';
const ROLE_SQL = 'infra/postgres/gatetest-scan-role.sql';

/** The elements of the named nft set, comments stripped. */
function nftSet(text, name) {
  const m = text.match(new RegExp(`set ${name} \\{[\\s\\S]*?elements = \\{([\\s\\S]*?)\\}`));
  if (!m) return [];
  return m[1].split('\n').map((l) => l.replace(/#.*/, '').trim().replace(/,$/, '')).filter(Boolean);
}

/** Every address range the unit's IPAddressDeny= lines deny, keywords expanded. */
function unitDenied(text) {
  const out = [];
  for (const line of text.split('\n')) {
    const m = line.match(/^IPAddressDeny=(.*)$/);
    if (!m) continue;
    for (const tok of m[1].trim().split(/\s+/)) out.push(...(KEYWORDS[tok] || [tok]));
  }
  return out;
}

const missing = (have, want) => want.filter((r) => !have.includes(r));
const unitEnv = (text) => Object.fromEntries(text.split('\n').filter((l) => l.startsWith('Environment=')).map((l) => l.slice('Environment='.length).split(/=(.*)/s).slice(0, 2)));

describe('scan egress wall: nftables file', () => {
  const nft = read(NFT);
  it('names every required IPv4 and IPv6 range', () => {
    assert.deepEqual(missing(nftSet(nft, 'blocked4'), REQUIRED_V4), []);
    assert.deepEqual(missing(nftSet(nft, 'blocked6'), REQUIRED_V6), []);
  });
  it('control: a file with a range removed is caught', () => {
    const broken = nft.replace(/\s*169\.254\.0\.0\/16,[^\n]*/, '');
    assert.deepEqual(missing(nftSet(broken, 'blocked4'), REQUIRED_V4), ['169.254.0.0/16']);
  });
  it('is keyed on the scan user, allows only the stub resolver, and denies host-local addresses', () => {
    assert.match(nft, /meta skuid != "gatetest-scan" return/);
    assert.match(nft, /ip daddr 127\.0\.0\.53 udp dport 53 accept/);
    assert.match(nft, /ip daddr 127\.0\.0\.53 tcp dport 53 accept/);
    assert.match(nft, /fib daddr type local jump deny/);
    assert.ok(nft.indexOf('127.0.0.53 udp') < nft.indexOf('fib daddr type local'), 'DNS is allowed before the local-address deny');
  });
  it('lives in its own table and never flushes the rule set (ufw is untouched)', () => {
    assert.match(nft, /^table inet gatetest_scan\s*\n\s*delete table inet gatetest_scan/m);
    assert.doesNotMatch(nft.replace(/#.*/g, ''), /flush ruleset|iptables|ufw/);
    assert.deepEqual(nft.match(/^\s*table (inet \w+)/gm).map((s) => s.trim()), ['table inet gatetest_scan', 'table inet gatetest_scan']);
  });
});

describe('scan worker unit', () => {
  const unit = read(UNIT);
  it('denies the same ranges as the nftables file (one definition of non-public)', () => {
    const denied = unitDenied(unit);
    assert.deepEqual(missing(denied, [...REQUIRED_V4, ...REQUIRED_V6]), []);
    assert.deepEqual([...new Set(denied)].sort(), [...new Set([...nftSet(read(NFT), 'blocked4'), ...nftSet(read(NFT), 'blocked6')])].sort());
  });
  it('allows only the stub resolver through the deny list', () => {
    assert.deepEqual(unit.match(/^IPAddressAllow=.*$/gm), ['IPAddressAllow=127.0.0.53/32']);
  });
  it('control: a unit that drops metadata from its deny list is caught', () => {
    const broken = unit.replace('localhost link-local multicast', 'localhost multicast');
    assert.ok(missing(unitDenied(broken), REQUIRED_V4).includes('169.254.0.0/16'));
  });
  it('runs unprivileged, with no environment file and no secret in Environment=', () => {
    assert.match(unit, /^User=gatetest-scan$/m);
    assert.doesNotMatch(unit, /^EnvironmentFile=/m);
    assert.deepEqual(lib.envViolations(unitEnv(unit)), []);
    assert.deepEqual(lib.envViolations({ ...unitEnv(unit), STRIPE_SECRET_KEY: 'x' }), ['STRIPE_SECRET_KEY'], 'control: a secret name is caught');
  });
  it('carries the sandbox directives and its resource caps', () => {
    for (const d of ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'PrivateTmp=yes', 'PrivateDevices=yes', 'CapabilityBoundingSet=', 'RestrictNamespaces=yes', 'MemoryMax=', 'CPUQuota=', 'TasksMax=', 'LimitFSIZE=', 'RuntimeDirectory=gatetest-scan', 'RestartPreventExitStatus=78']) {
      assert.ok(unit.includes(d), `missing ${d}`);
    }
    assert.match(unit, /ReadOnlyPaths=\/opt\/gatetest/);
    assert.match(unit, /InaccessiblePaths=.*\.env\.local/);
  });
  it('starts only after its prepare unit, which loads the wall and the database role', () => {
    assert.match(unit, /^Requires=gatetest-scan-prepare\.service$/m);
    const prep = read(PREPARE);
    assert.match(prep, /nft -f \/opt\/gatetest\/infra\/nftables\/gatetest-scan-egress\.nft/);
    assert.match(prep, /gatetest-scan-role\.sql/);
    assert.match(prep, /systemd-sysusers/);
  });
  it('is not installed or enabled by anything in the repo yet (the flag stays off)', () => {
    assert.doesNotMatch(read('scripts/new-box/bootstrap.sh'), /gatetest-scan-worker/);
    assert.equal(lib.workerMode({}), 'inline');
  });
});

describe('scan worker environment guard', () => {
  const secretNames = [...catalogue.REQUIRED.map((v) => v.name), ...catalogue.IMPORTANT.map((v) => v.name), ...catalogue.OPTIONAL, ...Object.keys(reserved.RESERVED || {})];
  it('refuses every catalogue and reserved name except the few non-secret ones', () => {
    assert.ok(secretNames.length > 40, 'positive control: the lists were read');
    for (const name of new Set(secretNames)) {
      const refused = lib.envViolations({ [name]: 'x' }).includes(name);
      assert.equal(refused, !lib.ALLOWED_CATALOGUE_NAMES.includes(name), `${name}`);
    }
  });
  it('allows the unit-provided names and the GATETEST_SCAN_ prefix, nothing else', () => {
    assert.deepEqual(lib.envViolations({ PATH: '/bin', GATETEST_SCAN_RUNNER: '/x', GATETEST_SCAN_DB_URL: 'postgresql://u@localhost/d' }), []);
    assert.deepEqual(lib.envViolations({ MY_NEW_PROVIDER_KEY: 'x' }), ['MY_NEW_PROVIDER_KEY']);
  });
  it('the worker role has no password anywhere in its URL or SQL', () => {
    assert.doesNotMatch(unitEnv(read(UNIT)).GATETEST_SCAN_DB_URL, /:[^@/]*@/);
    assert.doesNotMatch(read(ROLE_SQL).replace(/--.*/g, ''), /PASSWORD/i);
    assert.match(read(ROLE_SQL), /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
  });
});

describe('scan worker mode and isolation', () => {
  it('flag values: default inline, separate, anything else throws', () => {
    assert.equal(lib.workerMode({ GATETEST_SCAN_WORKER: 'separate' }), 'separate');
    assert.equal(lib.workerMode({ GATETEST_SCAN_WORKER: '' }), 'inline');
    assert.throws(() => lib.workerMode({ GATETEST_SCAN_WORKER: 'yes' }), /must be one of/);
  });
  it('the canary has a positive control: with no wall it reports open', async () => {
    assert.equal((await lib.egressCanary()).state, 'open');
  });
  it('refuses to scan without a proven wall; a dev machine is labelled NOT ISOLATED', async () => {
    const blocked = await lib.establishIsolation({ platform: 'linux', canary: async () => ({ state: 'blocked', detail: 'EPERM' }) });
    assert.equal(blocked.isolation.isolated, true);
    const open = await lib.establishIsolation({ platform: 'linux', canary: async () => ({ state: 'open', detail: 'connected' }) });
    assert.equal(open.ok, false);
    assert.match(open.reason, /NOT active/);
    const mac = await lib.establishIsolation({ platform: 'darwin' });
    assert.equal(mac.ok, false);
    const dev = await lib.establishIsolation({ platform: 'darwin', env: { GATETEST_SCAN_WORKER_ALLOW_UNISOLATED: '1' } });
    assert.equal(dev.isolation.isolated, false);
    assert.match(dev.isolation.detail, /NOT ISOLATED/);
  });
});

describe('scan worker entrypoint', () => {
  const run = (env) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'scan-worker.js')], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
  it('flag off: exits 0 and says scans are NOT isolated', () => {
    const r = run({});
    assert.equal(r.status, 0);
    assert.match(r.stdout, /NOT isolated/);
  });
  it('refuses a polluted environment (exit 78) without echoing the value', () => {
    const r = run({ GATETEST_SCAN_WORKER: 'separate', STRIPE_SECRET_KEY: 'sk_live_do_not_print' });
    assert.equal(r.status, 78);
    assert.match(r.stderr, /STRIPE_SECRET_KEY/);
    assert.doesNotMatch(r.stdout + r.stderr, /sk_live_do_not_print/);
  });
  it('refuses to start without a runner, and without the wall (not checked is not a pass)', () => {
    const noRunner = run({ GATETEST_SCAN_WORKER: 'separate' });
    assert.equal(noRunner.status, 78);
    assert.match(noRunner.stderr, /GATETEST_SCAN_RUNNER/);
    const noWall = run({ GATETEST_SCAN_WORKER: 'separate', GATETEST_SCAN_RUNNER: path.join(ROOT, 'tests/fixtures/scan-worker/runner.js'), GATETEST_SCAN_DB_URL: 'postgresql://u@localhost/d' });
    assert.equal(noWall.status, 78);
    assert.match(noWall.stderr, /egress wall/);
  });
});
