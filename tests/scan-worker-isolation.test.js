// =============================================================================
// SCANNER ISOLATION: STRUCTURE AND CONTROLS (ADR-010)
// =============================================================================
// The kernel wall itself is proven on a real kernel by
// scripts/ops/scan-egress-docker-proof.sh and scripts/ops/scan-unit-docker-proof.sh;
// the queue and role by tests/heavy/scan-worker-real-postgres.test.js. This file
// pins what can be checked anywhere:
//   - ONE range list (src/core/non-public-ranges.js) generates the nftables sets
//     and the unit's IPAddressDeny=; the generator's --check is a test; the SSRF
//     guard agrees with the list (the TEST-NET difference is named and pinned);
//   - the units: separate uids, no EnvironmentFile, an allowlisted filesystem,
//     AF_UNIX only for the supervisor, the job socket;
//   - the canary accepts only ECONNREFUSED / timeout as "blocked", covers metadata
//     and RFC 1918, and runs per job;
//   - git hardening, and the strict scan-result schema;
//   - the worker refuses a polluted environment and an unproven wall, and says out
//     loud when the flag is off;
//   - each check has a control: a planted defect that must be caught.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(ROOT, p), 'utf8');
const lib = require('../website/app/lib/scan-worker-process.js');
const canary = require('../website/app/lib/scan-egress-canary.js');
const { runChild } = require('../website/app/lib/scan-worker-child.js');
const git = require('../website/app/lib/scan-git-hardening.js');
const { validateScanResult, LIMITS } = require('../website/app/lib/scan-result-schema.js');
const catalogue = require('../website/app/lib/env-catalogue.js');
const reserved = require('../website/app/lib/secrets/reserved.js');
const { NON_PUBLIC_V4, NON_PUBLIC_V6 } = require('../src/core/non-public-ranges.js');
const ssrf = require('../src/core/ssrf-guard.js');

const NFT = 'infra/nftables/gatetest-scan-egress.nft';
const WORKER = 'infra/systemd/gatetest-scan-worker.service';
const JOB = 'infra/systemd/gatetest-scan-job@.service';
const SOCKET = 'infra/systemd/gatetest-scan-job.socket';
const PREPARE = 'infra/systemd/gatetest-scan-prepare.service';
const ROLE_SQL = 'infra/postgres/gatetest-scan-role.sql';
const cidrs = (rows) => rows.map((r) => r[0]);
const missing = (have, want) => want.filter((r) => !have.includes(r));
const REQUIRED = ['192.31.196.0/24', '192.52.193.0/24', '192.175.48.0/24', '2001:20::/28', '169.254.0.0/16', '10.0.0.0/8', '100.64.0.0/10', 'fc00::/7', '64:ff9b::/96', '::ffff:0:0/96'];

function nftSet(text, name) {
  const m = text.match(new RegExp(`set ${name} \\{[\\s\\S]*?elements = \\{([\\s\\S]*?)\\n\\t\\t\\}`));
  if (!m) return [];
  return m[1].split('\n').map((l) => l.replace(/#.*/, '').trim().replace(/,$/, '')).filter(Boolean);
}
const unitDenied = (text) => text.split('\n').filter((l) => /^IPAddressDeny=/.test(l)).flatMap((l) => l.slice('IPAddressDeny='.length).trim().split(/\s+/));
const unitEnv = (text) => Object.fromEntries(text.split('\n').filter((l) => l.startsWith('Environment=')).map((l) => l.slice('Environment='.length).split(/=(.*)/s).slice(0, 2)));
const directive = (text, key) => text.split('\n').filter((l) => l.startsWith(`${key}=`)).map((l) => l.slice(key.length + 1));

describe('one range list: generated into both layers, and agreed by the SSRF guard', () => {
  it('lists the special-use ranges the review named, and the generator finds no drift', () => {
    assert.deepEqual(missing([...cidrs(NON_PUBLIC_V4), ...cidrs(NON_PUBLIC_V6)], REQUIRED), []);
    const r = spawnSync(process.execPath, [path.join(ROOT, 'scripts/ops/gen-scan-egress.js'), '--check'], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
  it('the nftables sets and the unit deny lines equal the list exactly', () => {
    const want = [...cidrs(NON_PUBLIC_V4), ...cidrs(NON_PUBLIC_V6)].sort();
    assert.deepEqual([...nftSet(read(NFT), 'blocked4'), ...nftSet(read(NFT), 'blocked6')].sort(), want);
    assert.deepEqual(unitDenied(read(JOB)).sort(), want);
  });
  it('control: a hand edit that drops a range is caught by the generator check', () => {
    const p = path.join(ROOT, NFT);
    const orig = fs.readFileSync(p, 'utf8');
    try {
      fs.writeFileSync(p, orig.replace(/\t\t\t192\.52\.193\.0\/24,[^\n]*\n/, ''));
      assert.equal(spawnSync(process.execPath, [path.join(ROOT, 'scripts/ops/gen-scan-egress.js'), '--check'], { encoding: 'utf8' }).status, 1);
    } finally { fs.writeFileSync(p, orig); }
  });
  it('src/core/ssrf-guard.js blocks the first and last address of every listed range, except the named TEST-NET rows', () => {
    const v4 = (cidr) => { const [a, bits] = cidr.split('/'); const n = a.split('.').reduce((x, o) => x * 256 + Number(o), 0); const size = 2 ** (32 - Number(bits)); const first = Math.floor(n / size) * size; const f = (x) => [24, 16, 8, 0].map((s) => Math.floor(x / 2 ** s) % 256).join('.'); return [f(first), f(first + size - 1)]; };
    const v6 = (cidr) => {
      const [a, bits] = cidr.split('/');
      const halves = a.split('::');
      const head = halves[0] ? halves[0].split(':') : [];
      const tail = halves[1] ? halves[1].split(':') : [];
      const groups = [...head, ...Array(8 - head.length - tail.length).fill('0'), ...tail].map((g) => parseInt(g, 16));
      let n = groups.reduce((x, g) => (x << 16n) | BigInt(g), 0n);
      const hostBits = 128n - BigInt(bits);
      const first = (n >> hostBits) << hostBits;
      const last = first | ((1n << hostBits) - 1n);
      const fmt = (x) => Array.from({ length: 8 }, (_, i) => ((x >> BigInt((7 - i) * 16)) & 0xffffn).toString(16)).join(':');
      n = 0n; return [fmt(first), fmt(last)];
    };
    const notBlocked = [];
    for (const [cidr] of NON_PUBLIC_V4) if (!v4(cidr).every((ip) => ssrf.isPrivateOrReservedIp(ip))) notBlocked.push(cidr);
    for (const [cidr] of NON_PUBLIC_V6) if (!v6(cidr).every((ip) => ssrf.isPrivateOrReservedIp(ip))) notBlocked.push(cidr);
    // The documentation TEST-NETs are deliberately not refused by the application guard (its own tests and
    // fixtures use them as stand-in public addresses); the kernel wall refuses them. Any other difference is drift.
    assert.deepEqual(notBlocked.sort(), ['192.0.2.0/24', '198.51.100.0/24', '203.0.113.0/24']);
    assert.equal(ssrf.isPrivateOrReservedIp('1.1.1.1'), false, 'control: a public address is not refused');
  });
});

describe('scan egress wall: nftables file', () => {
  const nft = read(NFT);
  it('is keyed on both scan users, allows only the stub resolver, and denies host-local addresses', () => {
    assert.match(nft, /meta skuid != \{ "gatetest-scan", "gatetest-scanjob" \} return/);
    assert.match(nft, /ip daddr 127\.0\.0\.53 udp dport 53 accept/);
    assert.match(nft, /ip daddr 127\.0\.0\.53 tcp dport 53 accept/);
    assert.match(nft, /fib daddr type local jump deny/);
    assert.ok(nft.indexOf('127.0.0.53 udp') < nft.indexOf('fib daddr type local'), 'DNS is allowed before the local-address deny');
  });
  it('lives in its own table and never flushes the rule set (ufw is untouched)', () => {
    assert.match(nft, /^table inet gatetest_scan\s*\n\s*delete table inet gatetest_scan/m);
    assert.doesNotMatch(nft.replace(/#.*/g, ''), /flush ruleset|iptables|ufw/);
  });
});

describe('scan plane units', () => {
  const worker = read(WORKER);
  const job = read(JOB);
  it('the supervisor and the child run as DIFFERENT unprivileged users; only the supervisor has a database role', () => {
    assert.deepEqual(directive(worker, 'User'), ['gatetest-scan']);
    assert.deepEqual(directive(job, 'User'), ['gatetest-scanjob']);
    assert.match(read('infra/sysusers.d/gatetest-scan.conf'), /^u gatetest-scanjob /m);
    assert.doesNotMatch(read(ROLE_SQL), /gatetest-scanjob/);
    assert.doesNotMatch(job.replace(/^#.*$/gm, ''), /postgres|GATETEST_SCAN_DB_URL/i);
  });
  it('the child gets its job on stdin from a socket-activated instance the supervisor can start without privilege', () => {
    const sock = read(SOCKET);
    assert.match(sock, /^Accept=yes$/m);
    assert.match(sock, /^MaxConnections=1$/m);
    assert.match(sock, /^SocketUser=gatetest-scan$/m);
    assert.match(sock, /^SocketMode=0600$/m);
    assert.match(job, /^StandardInput=socket$/m);
    assert.match(job, /^StandardOutput=socket$/m);
    assert.match(worker, /^Requires=.*gatetest-scan-job\.socket/m);
  });
  it('has no EnvironmentFile and no secret name in Environment=', () => {
    for (const u of [worker, job]) {
      assert.doesNotMatch(u, /^EnvironmentFile=/m);
      assert.deepEqual(lib.envViolations(unitEnv(u)), []);
    }
    assert.deepEqual(lib.envViolations({ ...unitEnv(worker), STRIPE_SECRET_KEY: 'x' }), ['STRIPE_SECRET_KEY'], 'control: a secret name is caught');
  });
  it('filesystem is an allowlist: an empty root plus named read-only binds; nothing else is visible', () => {
    for (const u of [worker, job]) {
      assert.deepEqual(directive(u, 'TemporaryFileSystem'), ['/:ro']);
      assert.deepEqual(directive(u, 'ProtectSystem'), [], 'ProtectSystem=strict silently defeats TemporaryFileSystem=/ (measured on systemd 255)');
      assert.deepEqual(directive(u, 'ReadOnlyPaths'), [], 'no blanket ReadOnlyPaths');
      const binds = directive(u, 'BindReadOnlyPaths').flatMap((l) => l.replace(/^-/, '').split(/\s+/));
      for (const b of binds) {
        assert.doesNotMatch(b, /^\/(var|root|home|srv|mnt|media|boot)(\/|$)/, `${b}`);
        assert.doesNotMatch(b, /letsencrypt|docker|\.env|gatetest\/unit-env|backups|^\/opt\/gatetest$|^\/run$|^\/etc$/, `${b}`);
      }
      assert.ok(binds.includes('/usr'));
    }
    const wb = directive(worker, 'BindReadOnlyPaths').join(' ');
    assert.match(wb, /\/run\/postgresql/);
    assert.match(wb, /\/run\/gatetest-scan-job/);
    assert.doesNotMatch(directive(job, 'BindReadOnlyPaths').join(' '), /\/run\/postgresql|gatetest-scan-job/, 'the child cannot see the database socket');
    assert.match(directive(job, 'BindReadOnlyPaths').join(' '), /\/run\/systemd\/resolve/);
  });
  it('the supervisor speaks unix sockets only and no IP at all; the child alone has the network, behind the wall', () => {
    assert.deepEqual(directive(worker, 'RestrictAddressFamilies'), ['AF_UNIX']);
    assert.deepEqual(directive(worker, 'IPAddressDeny'), ['any']);
    assert.deepEqual(directive(job, 'RestrictAddressFamilies'), ['AF_UNIX AF_INET AF_INET6']);
    assert.deepEqual(directive(job, 'IPAddressAllow'), ['127.0.0.53/32']);
    assert.ok(missing(unitDenied(job), REQUIRED).length === 0);
    assert.ok(missing(unitDenied(job.replace('169.254.0.0/16', '')), REQUIRED).includes('169.254.0.0/16'), 'control: a unit without metadata is caught');
  });
  it('carries the sandbox directives and resource caps', () => {
    for (const u of [worker, job]) {
      for (const d of ['NoNewPrivileges=yes', 'PrivateTmp=yes', 'PrivateDevices=yes', 'CapabilityBoundingSet=', 'RestrictNamespaces=yes', 'MemoryMax=', 'CPUQuota=', 'TasksMax=', 'LimitCORE=0']) assert.ok(u.includes(d), `missing ${d}`);
    }
    assert.match(job, /^RuntimeMaxSec=/m);
    assert.match(job, /^LimitFSIZE=/m);
    assert.match(worker, /RestartPreventExitStatus=78/);
  });
  it('starts only after its prepare unit; nothing in the repo installs or enables it yet (the flag stays off)', () => {
    assert.match(worker, /^Requires=gatetest-scan-prepare\.service/m);
    const prep = read(PREPARE);
    assert.match(prep, /nft -f \/opt\/gatetest\/infra\/nftables\/gatetest-scan-egress\.nft/);
    assert.match(prep, /gatetest-scan-role\.sql/);
    assert.match(prep, /systemd-sysusers/);
    // Bootstrap creates the two ACCOUNTS (from infra/sysusers.d, so the egress rules
    // validate on a fresh box) but installs and enables none of the scan UNITS.
    for (const f of ['scripts/new-box/bootstrap.sh', 'scripts/new-box/lib-nft.sh']) {
      assert.doesNotMatch(read(f).replace(/^\s*#.*$/gm, ''), /gatetest-scan-(worker|prepare|job)|systemctl (enable|start)[^\n]*scan/, f);
    }
    assert.equal(lib.workerMode({}), 'inline');
  });
  it('the ADR records that the web unit leaves root BEFORE the worker is enabled', () => {
    const adr = read('docs/plans/ADR-010-scanner-isolation.md');
    assert.match(adr, /before the worker is enabled/i);
    assert.match(adr, /Rotate/);
    assert.match(adr, /DNS tunnel/i);
  });
});

describe('database role', () => {
  const sql = read(ROLE_SQL).replace(/--.*/g, '');
  it('has no password, no bypass, and no table grant; only EXECUTE on token-bound functions', () => {
    assert.doesNotMatch(sql, /PASSWORD/i);
    assert.match(sql, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
    assert.doesNotMatch(sql, /GRANT\s+(SELECT|INSERT|UPDATE|DELETE|ALL)[^;]*\bON\b[^;]*\bTO\s+"gatetest-scan"/i);
    assert.equal((sql.match(/SECURITY DEFINER/g) || []).length, 4);
    for (const f of ['scan_worker_claim', 'scan_worker_heartbeat', 'scan_worker_credential', 'scan_worker_finish']) assert.match(sql, new RegExp(`GRANT EXECUTE ON FUNCTION public\\.%s|'${f}\\(`));
    assert.match(sql, /p_token text/);
    assert.equal((sql.match(/SET search_path = pg_catalog, public, pg_temp/g) || []).length, 4, 'pg_temp is last in every definer search_path');
    assert.match(sql, /LEAST\(GREATEST\(p_concurrency, 1\), 2\)/, 'the claim pins concurrency server-side');
  });
});

describe('scan worker environment guard', () => {
  const secretNames = [...catalogue.REQUIRED.map((v) => v.name), ...catalogue.IMPORTANT.map((v) => v.name), ...catalogue.OPTIONAL, ...Object.keys(reserved.RESERVED || {})];
  it('refuses every catalogue and reserved name except the few non-secret ones', () => {
    assert.ok(secretNames.length > 40, 'positive control: the lists were read');
    for (const name of new Set(secretNames)) {
      assert.equal(lib.envViolations({ [name]: 'x' }).includes(name), !lib.ALLOWED_CATALOGUE_NAMES.includes(name), `${name}`);
    }
  });
  it('allows the unit-provided names and the GATETEST_SCAN_ prefix, nothing else', () => {
    assert.deepEqual(lib.envViolations({ PATH: '/bin', GATETEST_SCAN_RUNNER: '/x', GATETEST_SCAN_DB_URL: 'postgresql://u@localhost/d' }), []);
    assert.deepEqual(lib.envViolations({ MY_NEW_PROVIDER_KEY: 'x' }), ['MY_NEW_PROVIDER_KEY']);
  });
  it('the role URL carries no password', () => {
    assert.doesNotMatch(unitEnv(read(WORKER)).GATETEST_SCAN_DB_URL, /:[^@/]*@/);
  });
});

describe('egress canary', () => {
  const fake = (byTarget, loopback) => (opts) => {
    const { EventEmitter } = require('node:events');
    const s = new EventEmitter();
    s.destroy = () => {}; s.setTimeout = (ms, cb) => { s.onTimeout = cb; };
    const outcome = opts.host === '127.0.0.1' ? loopback : (byTarget[opts.host] || 'timeout');
    setImmediate(() => {
      if (outcome === 'open') s.emit('connect');
      else if (outcome === 'timeout') s.onTimeout();
      else s.emit('error', Object.assign(new Error(outcome), { code: outcome }));
    });
    return s;
  };
  it('accepts only ECONNREFUSED and a timeout as blocked', async () => {
    assert.equal((await canary.egressCanary({ connect: fake({}, 'ECONNREFUSED') })).state, 'blocked');
    assert.equal((await canary.egressCanary({ connect: fake({}, 'timeout') })).state, 'blocked');
    for (const code of ['EMFILE', 'EADDRNOTAVAIL', 'ENETUNREACH', 'EACCES', 'EPERM']) {
      const r = await canary.egressCanary({ connect: fake({}, code) });
      assert.equal(r.state, 'not_checked', code);
      const t = await canary.egressCanary({ connect: fake({ '169.254.169.254': code }, 'timeout') });
      assert.equal(t.state, 'not_checked', `target ${code}`);
    }
  });
  it('covers cloud metadata and RFC 1918, not only loopback: any connection is "open"', async () => {
    const names = canary.DEFAULT_TARGETS.map((t) => t.host);
    assert.ok(names.includes('169.254.169.254'));
    assert.ok(names.some((h) => h.startsWith('10.')) && names.some((h) => h.startsWith('172.31.')) && names.some((h) => h.startsWith('192.168.')));
    for (const h of names) {
      const r = await canary.egressCanary({ connect: fake({ [h]: 'open' }, 'ECONNREFUSED') });
      assert.equal(r.state, 'open', h);
      assert.match(r.detail, /CONNECTED/);
    }
  });
  it('has a positive control: with no wall the real probe on loopback reports open', async () => {
    const r = await canary.egressCanary({ timeoutMs: 800, targets: [] });
    assert.equal(r.state, 'open');
  });
  it('runs per job in the child: an unproven wall stops the job before the runner is loaded', async () => {
    let loaded = false;
    const job = JSON.stringify({ requireWall: true, runnerPath: 'x', repoUrl: 'u', tier: 't' });
    const loadRunner = () => { loaded = true; return { runScan: async () => ({ status: 'complete' }) }; };
    for (const state of ['open', 'not_checked']) {
      const a = await runChild(job, { canary: async () => ({ state, detail: 'd', checks: [] }), loadRunner });
      assert.equal(a.ok, false);
      assert.match(a.error, /wall-not-proven/);
    }
    assert.equal(loaded, false);
    const ok = await runChild(job, { canary: async () => ({ state: 'blocked', detail: 'd', checks: [] }), loadRunner });
    assert.equal(ok.ok, true);
    assert.equal(loaded, true, 'control: with the wall proven the runner runs');
    const probe = await runChild(JSON.stringify({ probe: true, requireWall: true }), { canary: async () => ({ state: 'blocked', detail: 'd', checks: [] }) });
    assert.equal(probe.probe.state, 'blocked');
  });
});

describe('scan worker mode and isolation', () => {
  it('flag values: default inline, separate, anything else throws', () => {
    assert.equal(lib.workerMode({ GATETEST_SCAN_WORKER: 'separate' }), 'separate');
    assert.equal(lib.workerMode({ GATETEST_SCAN_WORKER: '' }), 'inline');
    assert.throws(() => lib.workerMode({ GATETEST_SCAN_WORKER: 'yes' }), /must be one of/);
  });
  it('refuses to scan without a wall proven from the child; a dev run is labelled NOT ISOLATED', async () => {
    const sock = (state) => ({ kind: 'socket', exchange: async () => ({ text: JSON.stringify({ ok: true, probe: { state, detail: 'd' } }) }) });
    assert.equal((await lib.establishIsolation({ env: {}, transport: sock('blocked') })).isolation.isolated, true);
    const open = await lib.establishIsolation({ env: {}, transport: sock('open') });
    assert.equal(open.ok, false);
    assert.match(open.reason, /NOT active/);
    assert.equal((await lib.establishIsolation({ env: {}, transport: sock('not_checked') })).ok, false);
    assert.equal((await lib.establishIsolation({ env: {}, transport: { kind: 'socket', exchange: async () => ({ error: 'unreachable' }) } })).ok, false);
    assert.equal((await lib.establishIsolation({ env: {}, transport: { kind: 'local' } })).ok, false);
    const dev = await lib.establishIsolation({ env: { GATETEST_SCAN_WORKER_ALLOW_UNISOLATED: '1' }, transport: { kind: 'local' } });
    assert.equal(dev.isolation.isolated, false);
    assert.match(dev.isolation.detail, /NOT ISOLATED/);
  });
});

describe('git hardening', () => {
  it('turns off hooks, fsmonitor, non-https protocols and submodule recursion', () => {
    const args = git.gitArgs(['clone', 'x']);
    for (const c of ['core.hooksPath=/dev/null', 'core.fsmonitor=false', 'protocol.allow=never', 'protocol.https.allow=always', 'submodule.recurse=false']) assert.ok(args.includes(c), c);
    assert.deepEqual(args.slice(-2), ['clone', 'x']);
  });
  it('the environment drops inherited GIT_*, ignores system and global config, and points HOME at an empty dir', () => {
    const e = git.gitEnv({ PATH: '/bin', GIT_DIR: '/etc', GIT_SSH_COMMAND: 'evil', git_exec_path: '/x', HOME: '/root', STRIPE_SECRET_KEY: 'k' }, '/empty');
    assert.equal(e.GIT_CONFIG_NOSYSTEM, '1');
    assert.equal(e.GIT_CONFIG_GLOBAL, '/dev/null');
    assert.equal(e.GIT_ALLOW_PROTOCOL, 'https');
    assert.equal(e.HOME, '/empty');
    assert.equal(e.GIT_DIR, undefined);
    assert.equal(e.GIT_SSH_COMMAND, undefined);
    assert.equal(e.git_exec_path, undefined);
  });
  it('refuses every remote that is not plain https', () => {
    assert.equal(git.unsafeRemoteReason('https://github.com/a/b.git'), null);
    for (const u of ['file:///etc', 'ssh://git@host/x', 'git://host/x', 'http://host/x', 'ext::sh -c id', 'git@github.com:a/b.git', '/local/path', 'https://user:pw@host/x', 'https://h/x\nfoo', '']) assert.notEqual(git.unsafeRemoteReason(u), null, u);
  });
  it('rejects archive entries with .. segments, absolute paths and NUL', () => {
    for (const n of ['src/a.js', 'a/b/c.txt', 'dir..name/x', '..hidden']) assert.equal(git.unsafeArchiveEntryReason(n), null, n);
    for (const n of ['../x', 'a/../../x', '/etc/passwd', 'a\\..\\x', 'C:\\x', 'a\0b', '']) assert.notEqual(git.unsafeArchiveEntryReason(n), null, JSON.stringify(n));
  });
  it('rejects symlinks resolving outside the work directory, hard links and special files', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-out-'));
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-root-'));
    try {
      fs.writeFileSync(path.join(outside, 'secret'), 's');
      fs.writeFileSync(path.join(root, 'plain.txt'), 'x');
      fs.mkdirSync(path.join(root, 'sub'));
      fs.symlinkSync('../plain.txt', path.join(root, 'sub', 'inside-link'));
      const clean = git.checkTreeSafe(root);
      assert.deepEqual(clean, { ok: true, problems: [], entries: 3 }, 'control: a tree with a harmless inside symlink passes');
      fs.symlinkSync(outside, path.join(root, 'escape-dir'));
      fs.symlinkSync(path.join(outside, 'secret'), path.join(root, 'escape-file'));
      fs.symlinkSync('/nonexistent-target', path.join(root, 'dangling'));
      fs.linkSync(path.join(outside, 'secret'), path.join(root, 'hardlink'));
      const bad = git.checkTreeSafe(root);
      assert.equal(bad.ok, false);
      const text = bad.problems.join('\n');
      for (const needle of ['escape-dir', 'escape-file', 'dangling', 'hardlink']) assert.match(text, new RegExp(needle));
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('scan result schema (a result is untrusted input)', () => {
  const good = { status: 'complete', modules: [{ name: 'syntax', status: 'passed', checks: 2, issues: 0, duration: 3 }], totalModules: 1, completedModules: 1, totalIssues: 0, totalFixed: 0, duration: 5, findings: [{ rule: 'x', line: 3, text: '<img src=x onerror=1>' }] };
  it('accepts a real-shaped result', () => assert.equal(validateScanResult(good).ok, true));
  it('rejects unknown keys, bad types, prototype keys, deep nesting, big strings and oversized results', () => {
    const bad = (r) => assert.equal(validateScanResult(r).ok, false, JSON.stringify(r).slice(0, 80));
    bad({ ...good, evil: 1 });
    bad({ ...good, status: 'pwned' });
    bad({ ...good, totalIssues: 'many' });
    bad({ ...good, totalIssues: Infinity });
    bad({ ...good, modules: [{ ...good.modules[0], extra: 1 }] });
    bad({ ...good, modules: 'x' });
    bad(JSON.parse('{"status":"complete","engineMeta":{"__proto__":{"x":1}}}'));
    bad({ ...good, engineMeta: { a: { a: { a: { a: { a: { a: { a: { a: { a: { a: { a: 1 } } } } } } } } } } } });
    bad({ ...good, error: 'x'.repeat(LIMITS.maxString + 1) });
    bad({ ...good, findings: Array.from({ length: LIMITS.maxArray + 1 }, () => 1) });
    bad({ ...good, engineMeta: { blob: Array.from({ length: 100 }, () => 'y'.repeat(LIMITS.maxString)).join('') }, findings: Array.from({ length: 4000 }, () => ({ t: 'z'.repeat(LIMITS.maxString) })) });
    bad(null);
    bad([]);
  });
});

describe('scan worker entrypoint', () => {
  const run = (env) => spawnSync(process.execPath, [path.join(ROOT, 'scripts', 'scan-worker.js')], { env: { PATH: process.env.PATH, ...env }, encoding: 'utf8', timeout: 20000 });
  const RUNNER = path.join(ROOT, 'tests/fixtures/scan-worker/runner.js');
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
  it('refuses to start without a runner, and without a proven wall (not checked is not a pass)', () => {
    assert.match(run({ GATETEST_SCAN_WORKER: 'separate' }).stderr, /GATETEST_SCAN_RUNNER/);
    const base = { GATETEST_SCAN_WORKER: 'separate', GATETEST_SCAN_RUNNER: RUNNER, GATETEST_SCAN_DB_URL: 'postgresql://u@localhost/d' };
    const noSock = run({ ...base, GATETEST_SCAN_JOB_SOCKET: '/nonexistent/job.sock' });
    assert.equal(noSock.status, 78);
    assert.match(noSock.stderr, /egress wall/);
    const local = run(base);
    assert.equal(local.status, 78);
    assert.match(local.stderr, /egress wall/);
  });
});
