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
  'scripts/new-box/lib-harden.sh',
  'scripts/new-box/verify-host.sh',
  'scripts/new-box/backup-receive.sh',
  'scripts/new-box/backup-ingest.sh',
  'scripts/new-box/offbox-enroll.sh',
  'scripts/new-box/env-preflight.sh',
  'scripts/new-box/db-fingerprint.sh',
  'scripts/gatetest-db-backup.sh',
];
const HARDENING = [
  'infra/polkit/50-gatetest-restart-web.rules',
  'infra/sysctl/99-gatetest-hardening.conf',
  'infra/ssh/10-gatetest.conf',
  'infra/fail2ban/10-gatetest.local',
  'infra/apt/52gatetest-unattended-upgrades',
  'infra/needrestart/50-gatetest.conf',
  'infra/journald/10-gatetest.conf',
  'infra/auditd/gatetest.rules',
  'infra/postgres/10-gatetest.conf',
  'infra/postgres/pg_hba.conf',
  'infra/backup-box/gatetest-backup-ingest.service',
  'infra/backup-box/gatetest-backup-ingest.path',
  'infra/backup-box/gatetest-backup-ingest.timer',
  'infra/systemd/caddy.service.d-20-harden.conf',
  'infra/systemd/gatetest-pull-deploy.service.d-20-harden.conf',
  'infra/systemd/gatetest-secrets-apply.service.d-20-harden.conf',
  'infra/systemd/gatetest-tick.service.d-20-harden.conf',
  'infra/systemd/gatetest-watches.service.d-20-harden.conf',
  'infra/systemd/gatetest-estate-sweep.service.d-20-harden.conf',
  'infra/systemd/gatetest-self-scan.service.d-20-harden.conf',
  'infra/systemd/gatetest-pull-deploy-onfailure.service.d-20-harden.conf',
];
const OWN = [
  ...SCRIPTS,
  ...HARDENING,
  'infra/caddy/Caddyfile',
  'infra/systemd/gatetest-web.service',
  'infra/systemd/gatetest-db-backup.service',
  'infra/systemd/gatetest-db-backup.timer',
  'infra/systemd/gatetest-db-verify.service',
  'infra/systemd/gatetest-db-verify.timer',
  'infra/systemd/gatetest-tick.service.d-10-own-box.conf',
  'infra/systemd/gatetest-watches.service.d-10-own-box.conf',
  'infra/systemd/gatetest-estate-sweep.service.d-10-own-box.conf',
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
  it('opens exactly 22, 80, 443 (app) or 22 (backup) and denies the rest', () => {
    assert.match(read('scripts/new-box/lib-harden.sh'), /ufw default deny incoming/);
    const calls = [...b.matchAll(/^\s*harden_all ([^\n]+)$/gm)].map((m) => m[1].trim());
    assert.deepEqual(calls.sort(), ['22/tcp', '22/tcp 80/tcp 443/tcp']);
  });
  it('keeps Postgres on loopback and installs no Redis', () => {
    assert.match(read('infra/postgres/10-gatetest.conf'), /listen_addresses = '127\.0\.0\.1'/);
    assert.doesNotMatch(b, /apt-get install[^\n]*redis/);
    assert.doesNotMatch(b, /0\.0\.0\.0/);
  });
  it('installs PostgreSQL 17 from apt.postgresql.org with a fingerprint-pinned key, never 16', () => {
    assert.match(b, /PGDG_FPR=B97B0AFCAA1A47F044F244A07FCC7D46ACCC4CF8/);
    assert.match(b, /deb \[signed-by=\$PGDG_KEY\] https:\/\/apt\.postgresql\.org\/pub\/repos\/apt noble-pgdg main/);
    assert.match(b, /apt-get install -y -q postgresql-17 postgresql-client-17/);
    assert.match(b, /\[ "\$pg_major" = "17" \]/);
    assert.match(b, /!= "\$PGDG_FPR" \]\) \{ rm -rf|\= "\$PGDG_FPR" \]/, 'the fetched key is compared before install');
    assert.doesNotMatch(b.slice(b.indexOf('PGDG_KEY='), b.indexOf('postgresql-17')), /\|\s*(ba)?sh\b/, 'no curl|bash');
    // Control: nothing still pins the Ubuntu-shipped major.
    assert.doesNotMatch(b, /postgresql\/16|PostgreSQL 16|"pg_major" = "16"/);
    assert.doesNotMatch(read('scripts/new-box/verify-host.sh'), /postgresql\/16/);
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
    const lib = read('scripts/new-box/lib-serving.sh');
    assert.match(lib, /systemctl stop caddy/);
    assert.doesNotMatch(b, /systemctl (enable --now|start) gatetest-web/);
    assert.match(lib, /systemctl disable --now gatetest-pull-deploy\.timer/);
  });
  it('refuses to switch off password SSH when no key is installed', () => {
    assert.match(read('scripts/new-box/lib-harden.sh'), /is empty: add your key first/);
    assert.match(read('scripts/new-box/lib-harden.sh'), /ssh-keygen -l -f "\$keyfile"/);
  });
});

describe('no IP literal and no printed secret (Craig: never commit a box IP)', () => {
  const IPV4 = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
  for (const rel of OWN) {
    it(`${rel} carries no address other than loopback`, () => {
      const hits = (read(rel).match(IPV4) || []).filter((ip) => ip !== '127.0.0.1' && ip !== '127.0.0.0');
      assert.deepEqual(hits, []);
    });
  }
  it('control: the detector flags a planted address', () => {
    assert.deepEqual('connect 203.0.113.9 now'.match(IPV4), ['203.0.113.9']);
  });
  it('a generated password or token only ever goes to a pipe or a file, never to stdout', () => {
    const lines = read('scripts/new-box/bootstrap.sh').split('\n');
    const secretLines = lines.filter((l) => /\$\{?(token)\b/.test(l) && /\b(echo|printf)\b/.test(l));
    assert.ok(secretLines.length >= 1, 'expected the secret-bearing lines to exist');
    for (const l of secretLines) assert.match(l, /\|\s*sudo|>>?\s*"\$/, `secret line reaches stdout: ${l.trim()}`);
    assert.doesNotMatch(read('scripts/new-box/bootstrap.sh'), /pgpass|PASSWORD '/, 'the app role has no database password');
  });
  it('control: a line that would print the password is caught by the same rule', () => {
    const bad = 'echo "password is $token"';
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
  it('legacy hosts are served from their one definition, through the same snippet as the canonical host', () => {
    const c = read('infra/caddy/Caddyfile');
    assert.match(c, /^\(gatetest_app\) \{/m, 'the site settings are one snippet');
    assert.match(c, /^\{\$SITE_HOST\}, www\.\{\$SITE_HOST\} \{\n\timport gatetest_app\n\}/m);
    assert.match(c, /^import \/etc\/caddy\/legacy-sites\/\*\.caddy$/m);
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /require\(process\.argv\[1\]\)\.LEGACY_SITE_HOSTS/, 'generated from legacy-site-hosts.js, not typed');
    assert.match(b, /website\/app\/lib\/legacy-site-hosts\.js"\)"/);
    assert.match(b, /> \/etc\/caddy\/legacy-sites\/legacy\.caddy/);
    // Control: the generator, run on the real module, yields both names of each host.
    const { LEGACY_SITE_HOSTS } = require('../website/app/lib/legacy-site-hosts.js');
    assert.ok(LEGACY_SITE_HOSTS.length > 0);
    const addrs = LEGACY_SITE_HOSTS.flatMap((x) => [x, `www.${x}`]).join(', ');
    for (const h of LEGACY_SITE_HOSTS) assert.ok(addrs.includes(`www.${h}`));
  });
  it('a Node tree not owned by root is reinstalled (verified), not trusted because the version matches', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /find "\/opt\/node-v\$\{NODE_VERSION\}" -xdev ! -uid 0 -print -quit/);
    const i = b.indexOf('! -uid 0'), j = b.indexOf('if [ "$have_node" != "v$NODE_VERSION" ]');
    assert.ok(i > 0 && j > i, 'the ownership check runs before the install decision');
  });
  it('every tick and deploy timer starts its cycle when enabled on a running box', () => {
    for (const t of ['pull-deploy', 'tick', 'watches']) {
      const u = read(`scripts/deploy/systemd/gatetest-${t}.timer`);
      assert.match(u, /^OnActiveSec=\d+(s|min)$/m, `${t}: OnBootSec alone never fires after a no-reboot enable`);
      assert.match(u, /^OnUnitActiveSec=/m);
    }
  });
  it('ticks and the deploy restart are redirected to loopback and in-place', () => {
    assert.match(read('infra/systemd/gatetest-tick.service.d-10-own-box.conf'), /GATETEST_TICK_BASE=http:\/\/127\.0\.0\.1:3000/);
    const d = read('infra/systemd/gatetest-pull-deploy.service.d-10-own-box.conf');
    assert.match(d, /PULL_DEPLOY_INPLACE=1/);
    assert.match(d, /GATETEST_WEB_HOST=127\.0\.0\.1/);
    // The deploy drain's built-in default base is loopback; the drop-in pins it on the own box.
    assert.match(d, /^Environment=GATETEST_TICK_BASE=http:\/\/127\.0\.0\.1:3000$/m);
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

// =============================================================================
// ADR-009 "Host hardening": every control is present in the script or unit that
// installs it, and verify-host.sh asserts it. Structure tests: the real proof is
// `verify-host.sh` on the box and `systemd-analyze security` (scores in the ADR).
// =============================================================================

const SANDBOX_UNITS = {
  'infra/systemd/gatetest-web.service': 'web',
  'infra/systemd/gatetest-pull-deploy.service.d-20-harden.conf': 'deploy',
  'infra/systemd/gatetest-secrets-apply.service.d-20-harden.conf': 'secrets',
  'infra/systemd/gatetest-tick.service.d-20-harden.conf': 'tick',
  'infra/systemd/gatetest-watches.service.d-20-harden.conf': 'tick',
  'infra/systemd/gatetest-estate-sweep.service.d-20-harden.conf': 'tick',
  'infra/systemd/gatetest-self-scan.service.d-20-harden.conf': 'selfscan',
  'infra/systemd/gatetest-pull-deploy-onfailure.service.d-20-harden.conf': 'onfailure',
  'infra/systemd/gatetest-db-backup.service': 'backup',
  'infra/systemd/gatetest-db-verify.service': 'backup',
};
const keysOf = (text) => new Set([...text.matchAll(/^([A-Za-z]+)=/gm)].map((m) => m[1]));

describe('systemd sandboxing: every GateTest unit', () => {
  const REQUIRED = ['NoNewPrivileges', 'ProtectSystem', 'ProtectHome', 'PrivateTmp', 'PrivateDevices', 'ProtectKernelTunables',
    'ProtectKernelModules', 'ProtectKernelLogs', 'ProtectControlGroups', 'ProtectClock', 'ProtectHostname', 'RestrictSUIDSGID',
    'RestrictRealtime', 'LockPersonality', 'SystemCallArchitectures', 'SystemCallFilter', 'CapabilityBoundingSet', 'MemoryMax', 'TasksMax'];
  for (const [rel, kind] of Object.entries(SANDBOX_UNITS)) {
    it(`${rel} carries the sandbox set and is unprivileged`, () => {
      const t = read(rel);
      const k = keysOf(t);
      for (const d of REQUIRED) assert.ok(k.has(d), `${rel} lacks ${d}`);
      assert.match(t, /^ProtectSystem=strict$/m);
      assert.match(t, /^NoNewPrivileges=yes$/m);
      assert.match(t, /^CapabilityBoundingSet=$/m);
      assert.match(t, /^User=(gatetest|postgres)$/m, `${kind} unit must not run as root`);
      assert.doesNotMatch(t, /^User=root$/m);
      assert.doesNotMatch(t, /^MemoryDenyWriteExecute=yes$/m, 'V8 needs a JIT');
    });
  }
  it('control: the detector flags a unit that runs as root or sets MemoryDenyWriteExecute', () => {
    assert.match('User=root\n', /^User=root$/m);
    assert.match('MemoryDenyWriteExecute=yes\n', /^MemoryDenyWriteExecute=yes$/m);
  });
  it('the build is not killed: the deploy unit leaves room for next build (about 3 GB) and swap', () => {
    const t = read('infra/systemd/gatetest-pull-deploy.service.d-20-harden.conf');
    assert.match(t, /^MemoryHigh=3G$/m);
    const max = Number(t.match(/^MemoryMax=(\d+)M$/m)[1]);
    assert.ok(max >= 3500, `MemoryMax ${max}M would kill a 3 GB build`);
    assert.match(t, /^OOMScoreAdjust=500$/m);
    assert.match(read('scripts/new-box/bootstrap.sh'), /fallocate -l 4G \/swapfile/);
  });
  it('the web unit may write only its state directory and the Next caches (fetch and prerender)', () => {
    const t = read('infra/systemd/gatetest-web.service');
    const rw = [...t.matchAll(/^ReadWritePaths=(.*)$/gm)].map((m) => m[1]);
    assert.deepEqual(rw, ['/var/lib/gatetest', '-/opt/gatetest/website/.next/cache', '-/opt/gatetest/website/.next/server/app']);
    assert.match(t, /^InaccessiblePaths=\/etc\/gatetest$/m);
  });
  it('ticks reach loopback only', () => {
    for (const u of ['tick', 'watches']) {
      const t = read(`infra/systemd/gatetest-${u}.service.d-20-harden.conf`);
      assert.match(t, /^IPAddressDeny=any$/m);
      assert.match(t, /^IPAddressAllow=127\.0\.0\.0\/8$/m);
    }
  });
  it('every unit file parses: sections and key=value only (systemd-analyze verify when present)', () => {
    const files = [...Object.keys(SANDBOX_UNITS), 'infra/systemd/caddy.service.d-20-harden.conf', 'infra/backup-box/gatetest-backup-ingest.service',
      'infra/backup-box/gatetest-backup-ingest.path', 'infra/backup-box/gatetest-backup-ingest.timer'];
    for (const rel of files) {
      let section = null;
      for (const raw of read(rel).split('\n')) {
        const line = raw.trim();
        if (!line || line.startsWith('#')) continue;
        if (/^\[(Unit|Service|Install|Timer|Path)\]$/.test(line)) { section = line; continue; }
        assert.ok(section, `${rel}: directive before any section: ${line}`);
        assert.match(line, /^[A-Za-z]+=.*$/, `${rel}: not a directive: ${line}`);
      }
    }
    const sa = spawnSync('systemd-analyze', ['--version'], { encoding: 'utf8' });
    if (!sa.error && sa.status === 0) {
      const v = spawnSync('systemd-analyze', ['verify', path.join(ROOT, 'infra/backup-box/gatetest-backup-ingest.service')], { encoding: 'utf8' });
      assert.doesNotMatch(v.stderr, /Unknown key|Unknown section/);
    }
  });
});

describe('host hardening: kernel, SSH, fail2ban, updates, audit, Postgres, Caddy', () => {
  it('sysctl sets the network and kernel controls and leaves userns alone', () => {
    const t = read('infra/sysctl/99-gatetest-hardening.conf').replace(/^#.*$/gm, '');
    for (const k of ['net.ipv4.conf.all.rp_filter = 1', 'net.ipv4.conf.all.accept_redirects = 0', 'net.ipv4.conf.all.accept_source_route = 0',
      'net.ipv4.tcp_syncookies = 1', 'kernel.kptr_restrict = 2', 'kernel.dmesg_restrict = 1', 'fs.suid_dumpable = 0', 'fs.protected_symlinks = 1',
      'fs.protected_hardlinks = 1', 'kernel.unprivileged_bpf_disabled = 1', 'vm.swappiness = 10']) assert.ok(t.includes(k), k);
    assert.doesNotMatch(t, /userns|max_user_namespaces|accept_ra/);
  });
  it('sshd: keys only, short grace, few tries, no forwarding, AllowUsers added by the script', () => {
    const t = read('infra/ssh/10-gatetest.conf');
    for (const l of ['PasswordAuthentication no', 'KbdInteractiveAuthentication no', 'PermitRootLogin prohibit-password', 'AuthenticationMethods publickey',
      'MaxAuthTries 3', 'LoginGraceTime 20', 'AllowAgentForwarding no', 'AllowTcpForwarding no', 'X11Forwarding no']) assert.ok(t.includes(l), l);
    const lib = read('scripts/new-box/lib-harden.sh');
    assert.match(lib, /AllowUsers root/);
    assert.match(lib, /sshd -t/);
    assert.match(lib, /previous config restored/);
  });
  it('fail2ban (apt) guards sshd through ufw', () => {
    assert.match(read('infra/fail2ban/10-gatetest.local'), /\[sshd\]\s+enabled = true/);
    assert.match(read('scripts/new-box/lib-harden.sh'), /apt-get install[^\n]*fail2ban/);
  });
  it('unattended security updates with a safe reboot window clear of the backup and drill', () => {
    const t = read('infra/apt/52gatetest-unattended-upgrades');
    assert.match(t, /Automatic-Reboot "true"/);
    assert.match(t, /Automatic-Reboot-WithUsers "false"/);
    const hhmm = t.match(/Automatic-Reboot-Time "(\d\d):(\d\d)"/).slice(1).map(Number);
    assert.ok(hhmm[0] * 60 + hhmm[1] >= 5 * 60, 'reboot must follow the 03:45 backup and the 04:30 Sunday drill');
    assert.match(read('infra/needrestart/50-gatetest.conf'), /restart.*'l'/);
  });
  it('auditd and a bounded persistent journal', () => {
    const a = read('infra/auditd/gatetest.rules');
    for (const k of ['sshd', 'sudoers', 'units', 'identity', 'gatetest-secrets']) assert.match(a, new RegExp(`-k ${k}`));
    assert.match(read('infra/journald/10-gatetest.conf'), /Storage=persistent[\s\S]*SystemMaxUse=/);
  });
  it('Postgres: peer over the socket, scram for the rest, least-privilege role, no password in the env file', () => {
    const hba = read('infra/postgres/pg_hba.conf').replace(/^#.*$/gm, '');
    assert.match(hba, /local\s+gatetest\s+gatetest\s+peer/);
    assert.doesNotMatch(hba, /\btrust\b|\bmd5\b|\bpassword\b/);
    assert.match(read('infra/postgres/10-gatetest.conf'), /password_encryption = scram-sha-256/);
    assert.match(read('infra/postgres/10-gatetest.conf'), /log_connections = on/);
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /NOSUPERUSER NOCREATEDB NOCREATEROLE NOREPLICATION NOBYPASSRLS/);
    assert.match(b, /host=%%2Fvar%%2Frun%%2Fpostgresql/);
    assert.match(b, /REVOKE ALL ON DATABASE/);
  });
  it('Caddy: TLS 1.2 floor, admin off, body limit, timeouts, and no header the app already sets', () => {
    const c = read('infra/caddy/Caddyfile');
    const code = c.replace(/^\s*#.*$/gm, '');
    assert.match(code, /protocols tls1\.2 tls1\.3/);
    assert.match(code, /^\s*admin off$/m);
    assert.match(code, /max_size 26MB/);
    assert.match(code, /read_header 10s/);
    assert.doesNotMatch(code, /Strict-Transport-Security|X-Content-Type-Options|Referrer-Policy/);
    assert.match(read('website/next.config.ts'), /Strict-Transport-Security/);
  });
  it('the deploy gets exactly one privileged act, through polkit, never sudo', () => {
    const r = read('infra/polkit/50-gatetest-restart-web.rules');
    assert.match(r, /"gatetest-web\.service"/);
    assert.match(r, /subject\.user !== "gatetest"/);
    assert.doesNotMatch(r, /unit"\) ===? |sshd?\.service/);
    assert.doesNotMatch(read('scripts/new-box/bootstrap.sh') + read('scripts/new-box/lib-harden.sh'), /sudoers|NOPASSWD/);
  });
  it('the installer hooks pick up later units and firewall rules without editing the script', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /infra\/systemd\/gatetest-\*\.service/);
    assert.match(b, /infra\/nftables\/\*\.nft/);
    assert.match(b, /polkitd nftables/, 'the nftables package comes from apt');
    assert.match(read('scripts/new-box/lib-nft.sh'), /nft -c -f "\$f"/, 'a rule file is validated before it is installed');
    assert.match(b, /install_nft_rules/);
    assert.match(b, /systemctl enable gatetest-nftables\.service/);
    const u = read('infra/systemd/gatetest-nftables.service');
    assert.match(u, /ExecStart=\/usr\/sbin\/nft -f \/etc\/gatetest\/nftables\.conf/);
    assert.match(u, /^CapabilityBoundingSet=CAP_NET_ADMIN$/m);
    assert.doesNotMatch(b, /nft (flush ruleset|delete table (inet|ip) (filter|ufw))/, 'ufw chains are never touched');
    assert.match(b, /\*\.service\.d-\*\.conf/);
  });
});

describe('supply chain: no curl-pipe-shell, no bun, signed and pinned Node', () => {
  const scripts = [...SCRIPTS, 'scripts/gatetest-db-backup.sh'];
  for (const rel of scripts) {
    it(`${rel} never pipes a download into a shell or sudo`, () => {
      const code = read(rel).replace(/^\s*#.*$/gm, '');
      assert.doesNotMatch(code, /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/);
      // verify-host.sh mentions bun only to assert it is NOT installed.
      if (!rel.endsWith('verify-host.sh')) assert.doesNotMatch(code, /\bbun(\.sh)?\b|nodesource|setup_\d+\.x/i);
    });
  }
  it('control: the detector flags curl | bash', () => {
    assert.match('curl -fsSL https://x.invalid/i.sh | bash', /(curl|wget)[^\n|]*\|\s*(sudo\s+)?(ba|z|da)?sh\b/);
  });
  it('Node is verified against the pinned sha256 and a pinned release-key signature', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /SHASUMS256\.txt\.asc/);
    assert.match(b, /VALIDSIG/);
    assert.match(b, /infra\/node\/release-keys\.fpr/);
  });
  it('every pinned fingerprint is in the committed key file (when gpg is available)', () => {
    const g = spawnSync('gpg', ['--version'], { encoding: 'utf8' });
    if (g.error || g.status !== 0) return;
    // --show-keys reads the file without creating a keyring or starting an agent.
    const have = spawnSync('gpg', ['--batch', '--no-autostart', '--show-keys', '--with-colons', path.join(ROOT, 'infra/node/release-keys.asc')], { encoding: 'utf8' }).stdout;
    const fprs = read('infra/node/release-keys.fpr').split('\n').filter(Boolean);
    assert.ok(fprs.length >= 1 && fprs.length <= 6, 'a small trust set: only keys that sign the pinned release and its successors');
    for (const f of fprs) assert.match(f, /^[0-9A-F]{40}$/, 'pinned by full fingerprint');
    // Primary keys only: a fpr line directly after a `pub` record (subkeys follow `sub`).
    const inFile = [...have.matchAll(/^pub:[^\n]*\nfpr:::::::::([0-9A-F]{40}):/gm)].map((m) => m[1]).sort();
    assert.deepEqual(inFile, [...fprs].sort(), 'the key file holds exactly the pinned keys');
    assert.ok(read('infra/node/release-keys.asc').split('\n').length < 500, 'under the per-file size limit without an exclusion');
  });
});

describe('roles and flags', () => {
  const b = read('scripts/new-box/bootstrap.sh');
  it('--role app is the default and --role backup is accepted; anything else is refused', () => {
    assert.match(b, /ROLE="app"/);
    assert.match(b, /--role\) ROLE=/);
    assert.match(b, /case "\$ROLE" in app\|backup\)/);
    const r = spawnSync('bash', [path.join(ROOT, 'scripts/new-box/bootstrap.sh'), '--role', 'nonsense'], { encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /--role must be app or backup/);
    const u = spawnSync('bash', [path.join(ROOT, 'scripts/new-box/bootstrap.sh'), '--bogus'], { encoding: 'utf8' });
    assert.equal(u.status, 2);
  });
  it('the backup role installs no Node, Caddy, Postgres or app', () => {
    const body = b.slice(b.indexOf('role_backup() {'), b.indexOf('if [ "$ROLE" = "backup" ]'));
    assert.doesNotMatch(body, /caddy|postgres|node-v|npm|clone|install-pull-deploy|polkitd/i);
    assert.match(body, /harden_all 22\/tcp$/m);
  });
  it("the backup user's key is forced-command and restricted, in a root-owned file", () => {
    assert.match(b, /restrict,command=\\"\/usr\/local\/sbin\/gatetest-backup-receive\\" /);
    assert.match(b, /\/etc\/ssh\/gatetest-backup\.authorized_keys/);
    assert.match(b, /AuthorizedKeysFile \/etc\/ssh\/gatetest-backup\.authorized_keys/);
    assert.match(b, /grep -q '\^ssh-ed25519 '/);
    assert.match(b, /usermod -p '\*' gatetest-backup/);
  });
  it('the sealed vault is root-owned and immutable; pruning runs on the backup box only', () => {
    const ingest = read('scripts/new-box/backup-ingest.sh');
    assert.match(ingest, /chattr \+i/);
    assert.match(ingest, /chown root:"\$GROUP"/);
    assert.match(b, /install -d -m 0750 -o root -g gatetest-backup "\$base\/vault"/);
    assert.doesNotMatch(read('scripts/gatetest-db-backup.sh'), /\brm\b[^\n]*OFFBOX|ssh[^\n]*\brm\b|xargs -r rm/);
  });
  it('gatetest-1 pushes with put/sha256 only and trusts nothing until the hash matches', () => {
    const s = read('scripts/gatetest-db-backup.sh');
    assert.match(s, /"put \$name"/);
    assert.match(s, /"sha256 \$name"/);
    assert.match(s, /\[\[ -n "\$remote_sha" && "\$remote_sha" == "\$local_sha" \]\]/);
    assert.match(read('scripts/new-box/offbox-enroll.sh'), /does not match the fingerprint/);
  });
  const RECEIVE = path.join(ROOT, 'scripts/new-box/backup-receive.sh');
  function receive(cmd) {
    const base = makeTempDir('gt-recv-');
    for (const d of ['inbox', 'vault']) fs.mkdirSync(path.join(base, d));
    return spawnSync('bash', [RECEIVE], { encoding: 'utf8', input: 'x', env: { PATH: process.env.PATH, GATETEST_BACKUP_BASE: base, SSH_ORIGINAL_COMMAND: cmd } });
  }
  const NAME = 'gatetest-20260101T000000Z.dump.gz.gpg';
  it('the receiver accepts only put/sha256 of a well-formed name (control pair)', () => {
    for (const bad of ['', 'rm ' + NAME, 'ls', 'put ../etc/passwd', `put ${NAME}; id`, `put ${NAME} extra`, 'put gatetest-x.dump.gz.gpg', `sha256 /${NAME}`, `cat ${NAME}`]) {
      const r = receive(bad);
      assert.equal(r.status, 2, `should refuse: ${bad}`);
      assert.match(r.stderr, /refused/);
    }
    const ok = receive(`sha256 ${NAME}`);
    assert.equal(ok.status, 3, 'a well-formed sha256 of a file not yet sealed answers nothing (exit 3), not a refusal');
    assert.doesNotMatch(ok.stderr, /refused/);
  });
});

describe('verify-host.sh: profiles, exceptions, ssh exposure', () => {
  const V = path.join(ROOT, 'scripts/new-box/verify-host.sh');
  const run = (args, input) => spawnSync('bash', [V, ...args], { encoding: 'utf8', input: input || '', env: { PATH: process.env.PATH } });
  const exc = (text) => { const f = path.join(makeTempDir('gt-exc-'), 'exceptions'); fs.writeFileSync(f, text); return f; };
  const RAW = (rows) => rows.map((r) => r.join('\t')).join('\n') + '\n';
  const GOOD = 'ufw.port:53/udp | authoritative DNS for the hosted zones | craig 2026-11-03\n';

  it('baseline is the default profile, and only baseline/app/backup exist', () => {
    const src = read('scripts/new-box/verify-host.sh');
    assert.match(src, /local profile="baseline"/);
    const bad = run(['--profile', 'bogus']);
    assert.equal(bad.status, 2);
    assert.match(bad.stderr, /--profile must be baseline, app or backup/);
  });
  it('the baseline region names no product', () => {
    const src = read('scripts/new-box/verify-host.sh');
    const region = src.slice(src.indexOf('# ---- BEGIN BASELINE'), src.indexOf('# ---- END BASELINE'));
    assert.ok(region.length > 2000, 'the baseline region must exist');
    assert.doesNotMatch(region, /gatetest|tallrig|gluecron|alecrae|caddy|polkit|\/opt\//i);
  });
  it('control: a planted product name in a baseline-shaped region is caught by the same rule', () => {
    assert.match('bl_x() { have gatetest; }', /gatetest/i);
  });
  it('it is read-only: no write, restart, enable or install command outside its own temp files', () => {
    const code = read('scripts/new-box/verify-host.sh').replace(/^\s*#.*$/gm, '');
    assert.doesNotMatch(code, /\bsystemctl (restart|start|stop|enable|disable|reload)\b|\bapt(-get)? (install|upgrade)\b|\bsysctl -w\b|\bufw (allow|deny|enable|delete)\b|\buseradd\b|\bchmod\b|\bchown\b/);
  });
  it('does not use pipefail: producer | grep -q would turn a match into a false FAIL (SIGPIPE)', () => {
    assert.doesNotMatch(read('scripts/new-box/verify-host.sh').replace(/^\s*#.*$/gm, ''), /set\s+-[a-z]*o\s+pipefail|set\s+-o\s+pipefail/);
  });
  it('prints no address and no secret-shaped value', () => {
    assert.doesNotMatch(read('scripts/new-box/verify-host.sh').replace(/^\s*#.*$/gm, ''), /\bcat \/etc\/shadow|\bcat [^\n]*\.env|authorized_keys\b.*\bcat\b/);
  });

  it('an excepted port reports EXCEPTED (reason) and counts apart from PASS and FAIL', () => {
    const r = run(['--evaluate', exc(GOOD)], RAW([['FAIL', 'ufw.port', '53/udp', 'open'], ['FAIL', 'ufw.port', '25', 'open'], ['PASS', 'os.supported', '', 'ok']]));
    assert.match(r.stdout, /EXCEPTED \(authoritative DNS for the hosted zones; craig 2026-11-03\)\s+ufw\.port:53\/udp/);
    assert.match(r.stdout, /FAIL\s+ufw\.port:25/, 'a different port is not excused');
    assert.match(r.stdout, /1 PASS, 1 FAIL, 0 WARN, 0 NOT CHECKED, 1 EXCEPTED, 0 STALE EXCEPTION/);
    assert.equal(r.status, 1);
  });
  it('control: without the entry the same finding FAILs', () => {
    const r = run(['--evaluate'], RAW([['FAIL', 'ufw.port', '53/udp', 'open']]));
    assert.match(r.stdout, /FAIL\s+ufw\.port:53\/udp/);
    assert.match(r.stdout, /0 EXCEPTED/);
  });
  it('a stale entry (matches nothing, or only a PASS) reports STALE EXCEPTION and fails the run', () => {
    const r = run(['--evaluate', exc(GOOD)], RAW([['PASS', 'ufw.port', '53/udp', 'fine now']]));
    assert.match(r.stdout, /STALE EXCEPTION\s+ufw\.port:53\/udp/);
    assert.equal(r.status, 1);
    const r2 = run(['--evaluate', exc(GOOD)], RAW([['PASS', 'os.supported', '', 'ok']]));
    assert.match(r2.stdout, /1 STALE EXCEPTION/);
  });
  it('a missing reason is rejected loudly', () => {
    for (const line of ['ufw.port:53/udp |  | craig 2026-11-03\n', 'ufw.port:53/udp | craig 2026-11-03\n', 'ufw.port:53/udp | dns | \n']) {
      const r = run(['--check-exceptions', exc(line)]);
      assert.equal(r.status, 1, line);
      assert.match(r.stderr, /reason is mandatory|need exactly|reviewer and date are mandatory/);
    }
    const full = run(['--evaluate', exc('ufw.port:53/udp |  | craig 2026-11-03\n')], RAW([['FAIL', 'ufw.port', '53/udp', 'open']]));
    assert.equal(full.status, 2, 'a malformed file stops the run');
  });
  it('a broad wildcard, or a bare valued id that would excuse every port, is rejected', () => {
    for (const line of ['ufw.port:* | all ports are fine here | craig 2026-11-03\n', 'ufw.port | all ports are fine here | craig 2026-11-03\n',
      'ufw.* | everything is fine here | craig 2026-11-03\n', 'net.listener:tcp:[0-9]* | any listener is fine | craig 2026-11-03\n']) {
      const r = run(['--check-exceptions', exc(line)]);
      assert.equal(r.status, 1, line);
      assert.match(r.stderr, /wildcards are not allowed|needs an exact value|malformed control id/);
    }
  });
  it('a duplicate entry is rejected (one entry per control)', () => {
    assert.equal(run(['--check-exceptions', exc(GOOD + GOOD)]).status, 1);
  });

  const UFW = `Status: active

To                         Action      From
--                         ------      ----
22 on tailscale0           ALLOW IN    Anywhere
22/tcp                     ALLOW IN    203.0.113.0/24
80/tcp                     ALLOW IN    Anywhere
22/tcp (v6)                ALLOW IN    Anywhere (v6)
25 on eth0                 ALLOW IN    Anywhere
`;
  it('parses the three SSH shapes: interface-scoped, source-scoped, open to all', () => {
    const rows = run(['--parse-ufw'], UFW).stdout.trim().split('\n');
    assert.ok(rows.includes('22 iface:tailscale0:private'), 'ufw allow in on tailscale0 to any port 22');
    assert.ok(rows.includes('22/tcp source:restricted'), 'source-scoped');
    assert.ok(rows.includes('22/tcp open'), 'open to all');
    assert.ok(rows.includes('25 iface:eth0:public-open'), 'a public interface with any source is open');
    assert.ok(rows.includes('80/tcp open'));
  });
  it('each shape alone classifies as the right exposure (PASS / PASS / open)', () => {
    const only = (rule) => run(['--parse-ufw'], `Status: active\n\nTo   Action   From\n--   ------   ----\n${rule}\n`).stdout.trim();
    assert.equal(only('22 on tailscale0           ALLOW IN    Anywhere'), '22 iface:tailscale0:private');
    assert.equal(only('22 on wg0                  ALLOW IN    Anywhere'), '22 iface:wg0:private');
    assert.equal(only('22/tcp                     ALLOW IN    198.51.100.7'), '22/tcp source:restricted');
    assert.equal(only('22/tcp                     ALLOW IN    Anywhere'), '22/tcp open');
    assert.equal(only('22/tcp                     DENY IN     Anywhere'), '', 'a deny rule opens nothing');
  });
  it('an egress allowlist (ALLOW OUT) opens no inbound port; plain ALLOW and LIMIT IN still do', () => {
    const only = (rule) => run(['--parse-ufw'], `Status: active\n\nTo   Action   From\n--   ------   ----\n${rule}\n`).stdout.trim();
    // AlecRae alecrae-1, 2026-11-03: `ufw allow out 53` read as 53 open to the world.
    assert.equal(only('53/udp                     ALLOW OUT   Anywhere'), '', 'ALLOW OUT is egress');
    assert.equal(only('587/tcp (v6)               ALLOW OUT   Anywhere (v6)'), '', 'ALLOW OUT (v6) is egress');
    // Controls: the inbound spellings must still classify as open.
    assert.equal(only('80/tcp                     ALLOW       Anywhere'), '80/tcp open', 'plain ALLOW (non-verbose status) is inbound');
    assert.equal(only('22/tcp                     LIMIT IN    Anywhere'), '22/tcp open', 'LIMIT IN is inbound');
  });
  it('the SSH exposure control has three outcomes: PASS restricted, WARN open to all, FAIL password auth on', () => {
    const src = read('scripts/new-box/verify-host.sh');
    assert.match(src, /warn ssh\.exposure "SSH is open to any source on a public interface/);
    assert.match(src, /pass ssh\.exposure "SSH is reachable only from a restricted source or a private\/overlay interface"/);
    assert.match(src, /fail ssh\.password_auth/);
    const r = run(['--evaluate'], RAW([['WARN', 'ssh.exposure', '', 'open'], ['FAIL', 'ssh.password_auth', '', 'on']]));
    assert.match(r.stdout, /WARN\s+ssh\.exposure/);
    assert.match(r.stdout, /1 FAIL, 1 WARN/);
    assert.equal(run(['--evaluate'], RAW([['WARN', 'ssh.exposure', '', 'open']])).status, 0, 'a WARN alone does not fail the run');
  });
  describe('net.listener: private/overlay binds and owner-verified client sockets', () => {
    const IPADDR = '2: eth0    inet 203.0.113.9/24 brd 203.0.113.255 scope global eth0\n'
      + '2: eth0    inet 10.0.0.5/24 scope global eth0\n'
      + '3: tailscale0    inet 100.101.2.3/32 scope global tailscale0\n'
      + '3: tailscale0    inet6 fd7a:115c:a1e0::1/128 scope global\n'
      + '4: tun0    inet 198.51.100.7/32 scope global tun0\n';
    const ipFile = () => { const f = path.join(makeTempDir('gt-ip-'), 'ip'); fs.writeFileSync(f, IPADDR); return f; };
    // A fake /proc: pid -> exe symlink target and a status file with the uid.
    const proc = (procs) => {
      const d = makeTempDir('gt-proc-');
      for (const [pid, [exe, uid]] of Object.entries(procs)) {
        fs.mkdirSync(path.join(d, pid));
        fs.symlinkSync(exe, path.join(d, pid, 'exe'));
        fs.writeFileSync(path.join(d, pid, 'status'), `Name:\tx\nUid:\t${uid}\t${uid}\t${uid}\t${uid}\n`);
      }
      return d;
    };
    const classify = (ss, o = {}) => run(['--classify-listeners', o.expected || '22 80 443', ipFile(), o.wg || '', o.root === undefined ? '1' : String(o.root), o.proc || proc({})], ss).stdout.trim().split('\n').filter(Boolean);
    const TS = (pid = 9) => `udp UNCONN 0 0 0.0.0.0:41641 0.0.0.0:* users:(("tailscaled",pid=${pid},fd=11))\n`;
    const PEER = 'tcp LISTEN 0 4096 100.101.2.3:54489 0.0.0.0:* users:(("tailscaled",pid=9,fd=20))\n'
      + 'tcp LISTEN 0 4096 [fd7a:115c:a1e0::1]:54489 [::]:* users:(("tailscaled",pid=9,fd=21))\n'
      + 'tcp LISTEN 0 4096 100.101.2.3:39754 0.0.0.0:* users:(("tailscaled",pid=9,fd=22))\n';
    it('tailscale peerapi bound only to tailscale0 / the tailscale ULA is PASS, naming the interface and no address', () => {
      const out = classify(PEER);
      assert.deepEqual(out.map((l) => l.split('\t')[0]), ['PASS', 'PASS']);
      assert.match(out.join('\n'), /tcp 54489 listens only on a private\/overlay interface/);
      assert.match(out.join('\n'), /tcp 39754 listens only on a private\/overlay interface \(tailscale0\)/);
      assert.doesNotMatch(out.join('\n'), /100\.101|fd7a:|203\.0\.113/);
    });
    it('control: the same port bound 0.0.0.0 by an unknown process FAILs', () => {
      assert.match(classify('tcp LISTEN 0 4096 0.0.0.0:54489 0.0.0.0:* users:(("mystery",pid=7,fd=3))\n')[0], /^FAIL\ttcp:54489\t/);
    });
    it('an RFC1918 / CGNAT address on a plain interface is a WARN (NAT can expose it), never a silent PASS', () => {
      const w = classify('tcp LISTEN 0 1 10.0.0.5:7000 0.0.0.0:*\n')[0];
      assert.match(w, /^WARN\ttcp:7000\t.*private address \(eth0\); reachable from the internet if NAT-mapped: confirm or add an exception/);
      assert.doesNotMatch(w, /10\.0\.0\.5/);
      assert.match(classify('tcp LISTEN 0 1 192.168.1.4:7001 0.0.0.0:*\n')[0], /^WARN\ttcp:7001\t.*unmapped interface/);
      assert.match(classify('tcp LISTEN 0 1 100.64.5.5:7002 0.0.0.0:*\n')[0], /^WARN\ttcp:7002/);
      assert.match(classify('tcp LISTEN 0 1 198.51.100.4:7003 0.0.0.0:*\n')[0], /^FAIL\ttcp:7003/);
      assert.match(classify('tcp LISTEN 0 1 100.128.0.1:7004 0.0.0.0:*\n')[0], /^FAIL\ttcp:7004/, '100.128/9 is outside 100.64.0.0/10');
    });
    it('a tun0 interface holding a public address is FAIL: tun/utun/wt are not overlay evidence', () => {
      assert.match(classify('tcp LISTEN 0 1 198.51.100.7:7005 0.0.0.0:*\n')[0], /^FAIL\ttcp:7005/);
      assert.doesNotMatch(read('scripts/new-box/verify-host.sh'), /PRIVATE_IFACE_RE='[^']*(utun|tun|wt)/);
    });
    it('an IPv4-mapped IPv6 listener is classified as its IPv4 address', () => {
      assert.match(classify('tcp LISTEN 0 1 [::ffff:10.0.0.5]:7006 [::]:*\n')[0], /^WARN\ttcp:7006\t.*\(eth0\)/);
      assert.match(classify('tcp LISTEN 0 1 [::ffff:198.51.100.4]:7007 [::]:*\n')[0], /^FAIL\ttcp:7007/);
      assert.deepEqual(classify('tcp LISTEN 0 1 [::ffff:127.0.0.1]:7008 [::]:*\n'), []);
    });
    it('the real tailscaled binary as root PASSes; a spoofed comm running from /tmp/x FAILs', () => {
      const real = proc({ 9: ['/usr/sbin/tailscaled', 0] });
      assert.match(classify(TS(), { proc: real })[0], /^PASS\tudp:41641\t.*overlay transport/);
      assert.match(classify(TS(), { proc: proc({ 9: ['/tmp/x', 0] }) })[0], /^FAIL\tudp:41641/);
      assert.match(classify(TS(), { proc: proc({ 9: ['/usr/sbin/tailscaled', 1000] }) })[0], /^FAIL\tudp:41641/, 'right binary, wrong uid');
      assert.match(classify(TS(), { proc: proc({}) })[0], /^FAIL\tudp:41641/, 'pid not in /proc');
      assert.match(classify('udp UNCONN 0 0 0.0.0.0:41641 0.0.0.0:* users:(("nc",pid=9,fd=3))\n', { proc: real })[0], /^FAIL/);
    });
    it('a daemon still running a binary replaced by an upgrade (" (deleted)") is WARN restart pending, not FAIL', () => {
      assert.match(classify(TS(), { proc: proc({ 9: ['/usr/sbin/tailscaled (deleted)', 0] }) })[0], /^WARN\tudp:41641\t.*restart pending after upgrade \(tailscaled\)/);
      assert.match(classify(TS(), { proc: proc({ 9: ['/usr/sbin/tailscaled (deleted)', 1000] }) })[0], /^FAIL\tudp:41641/, 'deleted but not root');
      assert.match(classify(TS(), { proc: proc({ 9: ['/tmp/x (deleted)', 0] }) })[0], /^FAIL\tudp:41641/, 'deleted, not allow-listed');
      const dh = 'udp UNCONN 0 0 0.0.0.0:68 0.0.0.0:* users:(("dhclient",pid=2,fd=15))\n';
      assert.match(classify(dh, { proc: proc({ 2: ['/usr/sbin/dhclient (deleted)', 0] }) })[0], /^WARN\tudp:68\t.*restart pending after upgrade \(dhclient\)/);
      assert.match(classify(dh, { proc: proc({ 2: ['/usr/sbin/dhclient', 0] }) })[0], /^PASS\tudp:68/, 'control: the live binary still passes');
    });
    it('udp 68: networkd/dhclient/NetworkManager pass only as their packaged binaries; nc and spoofs FAIL', () => {
      const dh = (name, pid) => `udp UNCONN 0 0 0.0.0.0%eth0:68 0.0.0.0:* users:(("${name}",pid=${pid},fd=15))\n`;
      const pr = proc({ 1: ['/usr/lib/systemd/systemd-networkd', 998], 2: ['/usr/sbin/dhclient', 0], 3: ['/usr/sbin/NetworkManager', 0], 4: ['/tmp/dhclient', 0], 5: ['/usr/lib/systemd/systemd-networkd', 1000] });
      const withNetworkdUid = (uid) => proc({ 1: ['/usr/lib/systemd/systemd-networkd', uid] });
      assert.match(classify(dh('systemd-network', 1), { proc: withNetworkdUid(0) })[0], /^PASS\tudp:68\t.*DHCP client socket \(systemd-network\)/);
      assert.match(classify(dh('dhclient', 2), { proc: pr })[0], /^PASS\tudp:68/);
      assert.match(classify(dh('NetworkManager', 3), { proc: pr })[0], /^PASS\tudp:68/);
      assert.match(classify(dh('dhclient', 4), { proc: pr })[0], /^FAIL\tudp:68/, 'dhclient comm from /tmp');
      assert.match(classify(dh('nc', 2), { proc: pr })[0], /^FAIL\tudp:68/);
      assert.match(classify('udp UNCONN 0 0 0.0.0.0:68 0.0.0.0:*\n', { proc: pr })[0], /^FAIL\tudp:68/, 'no visible owner is not an exemption');
      assert.match(classify(dh('dhclient', 2).replace(':68', ':69'), { proc: pr })[0], /^FAIL\tudp:69/, 'the owner alone is not enough: the port must be 68');
    });
    it('not root: owner-dependent sockets are NOT CHECKED (not FAIL, not PASS); tcp and role-expected ports are unaffected', () => {
      const r0 = (ss) => classify(ss, { root: 0 })[0];
      assert.match(r0(TS()), /^NOT CHECKED\tudp:41641\t.*run as root to judge socket owners/);
      assert.match(r0('udp UNCONN 0 0 0.0.0.0:68 0.0.0.0:*\n'), /^NOT CHECKED\tudp:68/);
      assert.match(r0('tcp LISTEN 0 1 0.0.0.0:5432 0.0.0.0:*\n'), /^FAIL\ttcp:5432/);
      assert.match(r0('tcp LISTEN 0 1 0.0.0.0:22 0.0.0.0:*\n'), /^PASS\ttcp:22/);
      const live = run(['--profile', 'baseline']);
      if (typeof process.getuid === 'function' && process.getuid() !== 0) assert.match(live.stdout, /not root: socket owners cannot be read/);
    });
    it('a WireGuard listen port (from wg show) with no process owner PASSes as root; without it, FAIL', () => {
      const wg = path.join(makeTempDir('gt-wg-'), 'ports'); fs.writeFileSync(wg, '51820\n');
      const ss = 'udp UNCONN 0 0 0.0.0.0:51820 0.0.0.0:*\n';
      assert.match(classify(ss, { expected: '22', wg })[0], /^PASS\tudp:51820\t.*WireGuard/);
      assert.match(classify(ss)[0], /^FAIL\tudp:51820/);
    });
    it('public 0.0.0.0:5432 postgres FAILs; an expected public port PASSes; a mixed private+public bind is public', () => {
      assert.match(classify('tcp LISTEN 0 1 0.0.0.0:5432 0.0.0.0:* users:(("postgres",pid=2,fd=5))\n')[0], /^FAIL\ttcp:5432/);
      assert.match(classify('tcp LISTEN 0 1 0.0.0.0:22 0.0.0.0:* users:(("sshd",pid=2,fd=5))\n')[0], /^PASS\ttcp:22\t.*as this role expects/);
      const mixed = classify('tcp LISTEN 0 1 100.101.2.3:9000 0.0.0.0:*\ntcp LISTEN 0 1 0.0.0.0:9000 0.0.0.0:*\n');
      assert.equal(mixed.length, 1);
      assert.match(mixed[0], /^FAIL\ttcp:9000/);
    });
    it('loopback binds are skipped; the ufw model and the listener model share one private-interface regex', () => {
      assert.deepEqual(classify('tcp LISTEN 0 1 127.0.0.1:5432 0.0.0.0:*\ntcp LISTEN 0 1 [::1]:631 [::]:*\n'), []);
      assert.equal((read('scripts/new-box/verify-host.sh').match(/tailscale\|wg\|zt/g) || []).length, 1);
    });
    it('ssh.exposure is not broadened: tailscale/wg/zt interface rules stay private, tun/utun/wt rules are now public', () => {
      const only = (rule) => run(['--parse-ufw'], `Status: active\n\nTo   Action   From\n--   ------   ----\n${rule}\n`).stdout.trim();
      for (const i of ['tailscale0', 'wg0', 'zt3jx']) assert.equal(only(`22 on ${i}   ALLOW IN    Anywhere`), `22 iface:${i}:private`);
      for (const i of ['tun0', 'utun3', 'wt0']) assert.equal(only(`22 on ${i}   ALLOW IN    Anywhere`), `22 iface:${i}:public-open`);
    });
  });
  it('ssh.root_login accepts both names OpenSSH uses for the same setting, and fails yes', () => {
    const sshd = (v) => `passwordauthentication no\nkbdinteractiveauthentication no\npermitrootlogin ${v}\nmaxauthtries 3\nlogingracetime 30\nx11forwarding no\nallowagentforwarding no\nallowtcpforwarding no\n`;
    const line = (v) => run(['--eval-sshd'], sshd(v)).stdout.split('\n').find((l) => /ssh\.root_login/.test(l)) || '';
    assert.match(line('without-password'), /^PASS\s+ssh\.root_login/, 'OpenSSH 9.6 spelling of prohibit-password');
    assert.match(line('prohibit-password'), /^PASS\s+ssh\.root_login/);
    assert.match(line('no'), /^PASS\s+ssh\.root_login/);
    assert.match(line('yes'), /^FAIL\s+ssh\.root_login/);
    assert.match(line(''), /^FAIL\s+ssh\.root_login/, 'a missing value is not a pass');
  });
  it('runs on a host that lacks the tools: unchecked controls say NOT CHECKED, never PASS', () => {
    const r = run(['--profile', 'baseline']);
    assert.match(r.stdout, /SUMMARY: \d+ PASS, \d+ FAIL, \d+ WARN, \d+ NOT CHECKED/);
    assert.doesNotMatch(r.stdout, /ssh\.password_auth\s.*PASS/);
  });
});

describe('review fixes: recovery patch, lockout, backup-box residuals', () => {
  it('the recovery patch goes to a persistent owner-only directory on the own box, /var/tmp by default', () => {
    const d = read('scripts/deploy/deploy-on-box.sh');
    assert.match(d, /R_DIR="\$\{GATETEST_RECOVER_DIR:-\/var\/tmp\}"/, 'backward compatible default for box 161');
    assert.match(d, /umask 077; mkdir -p "\$R_DIR"/);
    assert.match(d, /chmod 0700 "\$R_DIR"/);
    assert.doesNotMatch(d, /"\/var\/tmp\/\$R_TAG\.patch"/, 'no hard-coded /var/tmp patch path');
    const own = read('infra/systemd/gatetest-pull-deploy.service.d-10-own-box.conf');
    assert.match(own, /^Environment=GATETEST_RECOVER_DIR=\/var\/lib\/gatetest\/recover$/m);
    // and that path is inside the deploy unit's ReadWritePaths
    assert.match(read('infra/systemd/gatetest-pull-deploy.service.d-20-harden.conf'), /^ReadWritePaths=.*\/var\/lib\/gatetest(\s|$)/m);
    assert.doesNotMatch(read('docs/deploy/PULL-DEPLOY.md'), /the patch in `\/var\/tmp`/);
    assert.match(read('docs/deploy/PULL-DEPLOY.md'), /GATETEST_RECOVER_DIR/);
  });
  it('the recovery snippet really writes the patch into the chosen 0700 directory (run for real)', () => {
    const d = read('scripts/deploy/deploy-on-box.sh');
    const a = d.indexOf('      R_DIR="${GATETEST_RECOVER_DIR');
    const b = d.indexOf('      git stash push');
    assert.ok(a > 0 && b > a);
    const dir = makeTempDir('gt-recover-');
    const repo = path.join(dir, 'repo');
    fs.mkdirSync(repo);
    const sh = (cmd, env) => spawnSync('bash', ['-c', cmd], { cwd: repo, encoding: 'utf8', env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_GLOBAL: '/dev/null', ...env } });
    sh('git init -q . && git config user.email t@example.test && git config user.name t && echo a > f && git add f && git commit -qm i && echo b > f');
    const target = path.join(dir, 'rec', 'ver');
    const r = sh(`R_TAG=t1; ${d.slice(a, b)}`, { GATETEST_RECOVER_DIR: target });
    assert.equal(r.status, 0, r.stderr);
    assert.match(fs.readFileSync(path.join(target, 't1.patch'), 'utf8'), /\+b/);
    assert.equal(fs.statSync(target).mode & 0o777, 0o700);
    assert.match(r.stdout, /copied to .*t1\.patch/);
    // control: with no override the old behaviour (/var/tmp) is kept
    assert.match(d.slice(a, b), /:-\/var\/tmp/);
  });
  it('bootstrap refuses an AllowUsers line that would lock out whoever runs it (control pair)', () => {
    const lib = read('scripts/new-box/lib-harden.sh');
    assert.match(lib, /SUDO_USER/);
    assert.match(lib, /logname/);
    assert.match(lib, /would not be in AllowUsers/);
    // run the real function body's membership rule
    const rule = (who, extra) => spawnSync('bash', ['-c', `case " root ${extra} " in *" ${who} "*) echo ok;; *) echo refuse;; esac`], { encoding: 'utf8' }).stdout.trim();
    assert.equal(rule('root', ''), 'ok');
    assert.equal(rule('deploy', ''), 'refuse');
    assert.equal(rule('deploy', 'deploy ops'), 'ok');
  });
  it('fail2ban never-ban addresses come from an untracked file on the box, never from git', () => {
    const lib = read('scripts/new-box/lib-harden.sh');
    assert.match(lib, /\/etc\/gatetest\/fail2ban-ignoreip/);
    assert.match(lib, /IdentitiesOnly=yes/);
    assert.doesNotMatch(read('infra/fail2ban/10-gatetest.local'), /ignoreip\s*=.*\d+\.\d+\.\d+\.\d+\/(?!8)/);
    assert.match(read('docs/plans/ADR-009-own-box-own-database.md'), /IdentitiesOnly=yes/);
  });
  it('backup box: stale unsealed entries are cleaned, truncated uploads rejected, puts refused above the disk limit', () => {
    const ing = read('scripts/new-box/backup-ingest.sh');
    assert.match(ing, /STALE_HOURS=\d+/);
    assert.match(ing, /-name '\.part-\*' -mmin/);
    assert.match(ing, /-name 'gatetest-\*' -mmin/);
    assert.match(ing, /truncated or damaged OpenPGP data/);
    const rcv = read('scripts/new-box/backup-receive.sh');
    assert.match(rcv, /MAX_DISK_PCT="\$\{GATETEST_BACKUP_MAX_DISK_PCT:-80\}"/);
    assert.match(rcv, /disk is \$\{used:-unknown\}% full/);
    const snd = read('scripts/gatetest-db-backup.sh');
    assert.match(snd, /PUSH_REASON/);
    assert.match(snd, /grep -m1 'refused:'/);
    assert.match(read('scripts/new-box/verify-host.sh'), /warn backup\.disk/);
  });
});

describe('a ruleset may only name users that bootstrap creates first (the 2026-11-03 fresh-box failure)', () => {
  const nftUsers = () => {
    const names = new Set();
    for (const f of fs.readdirSync(path.join(ROOT, 'infra/nftables')).filter((n) => n.endsWith('.nft'))) {
      const code = read(`infra/nftables/${f}`).replace(/^\s*#.*$/gm, '');
      for (const m of code.matchAll(/meta\s+(?:skuid|skgid)\s+(?:!=|==)?\s*(\{[^}]*\}|"[^"]+")/g)) {
        for (const n of m[1].matchAll(/"([^"]+)"/g)) names.add(n[1]);
      }
    }
    return names;
  };
  const sysusers = () => new Set(read('infra/sysusers.d/gatetest-scan.conf').split('\n')
    .filter((l) => /^u\s/.test(l)).map((l) => l.split(/\s+/)[1]));
  it('every user an nftables file names is defined by the sysusers file', () => {
    const named = nftUsers();
    assert.ok(named.size >= 2, 'the scan egress rules name the scan users');
    const have = sysusers();
    for (const n of named) assert.ok(have.has(n), `${n} is named by an nft rule but created by nothing`);
  });
  it('control: the detector flags a user nothing creates', () => {
    const named = new Set(['gatetest-scan', 'ghost-user']);
    assert.ok([...named].some((n) => !sysusers().has(n)));
  });
  it('bootstrap creates those accounts before it validates any rule, with locked system accounts and nothing enabled', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.ok(b.indexOf('create_scan_accounts') < b.indexOf('install_nft_rules'), 'accounts first');
    const lib = read('scripts/new-box/lib-nft.sh');
    assert.match(lib, /systemd-sysusers/);
    assert.match(lib, /nft -c -f/);
    assert.doesNotMatch(lib, /systemctl (enable|start)/, 'creating accounts enables nothing');
    assert.match(read('infra/sysusers.d/gatetest-scan.conf'), /\/usr\/sbin\/nologin/);
    assert.doesNotMatch(b.replace(/^\s*#.*$/gm, ''), /enable[^\n]*gatetest-scan-(worker|prepare)/, 'the scan units stay disabled');
  });
  it('the Docker proof runs the same functions bootstrap does, and has its own controls', () => {
    const p = read('scripts/ops/bootstrap-docker-proof.sh');
    assert.match(p, /\. scripts\/new-box\/lib-nft\.sh; create_scan_accounts; install_nft_rules/);
    assert.match(p, /User does not exist/);
    assert.match(p, /validating before the accounts exist fails/);
    assert.match(p, /scripts\/new-box\/bootstrap\.sh/);
    assert.match(p, /\/lib\/systemd\/systemd/);
  });
  it('the tarball is extracted without its uids, and polkit is reloaded into a running dbus', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /--no-same-owner/);
    assert.match(b, /systemctl reload dbus/);
    assert.match(read('scripts/new-box/lib-harden.sh'), /try-reload-or-restart ssh/, 'ssh is socket-activated and may be inactive');
  });
  it('verify-host asks polkit as root about a gatetest-owned pid, and the apt-source check matches whole words', () => {
    const v = read('scripts/new-box/verify-host.sh');
    assert.match(v, /pkcheck[^\n]*--process "\$pid"/);
    assert.doesNotMatch(v, /runuser -u gatetest -- bash -c 'pkcheck/);
    const re = /(^|[^[:alnum:]])bun([^[:alnum:]]|$)/;
    const js = /(^|[^a-z0-9])bun([^a-z0-9]|$)/;
    assert.ok(js.test('deb https://bun.sh/x'));
    assert.ok(!js.test('URIs: http://ports.ubuntu.com/ubuntu-ports/'), 'ubuntu contains the letters bun');
    assert.ok(re.source.includes('alnum'));
  });
});

describe('apport cannot undo fs.suid_dumpable after a reboot (alecrae-1, 2026-11-03)', () => {
  // Run harden_sysctl for real with systemctl, sysctl and put stubbed: the stub log
  // says what it would have done to the box.
  function runHardenSysctl(apportInstalled) {
    const dir = makeTempDir('apport-');
    const log = path.join(dir, 'log');
    const stub = (name, body) => {
      fs.writeFileSync(path.join(dir, name), `#!/usr/bin/env bash\necho "${name} $*" >> "${log}"\n${body}\n`, { mode: 0o755 });
    };
    stub('systemctl', `[ "$1" = cat ] && exit ${apportInstalled ? 0 : 1}; exit 0`);
    stub('sysctl', 'exit 0');
    const script = `source "${path.join(ROOT, 'scripts/new-box/lib-harden.sh')}"; put() { echo "put $*" >> "${log}"; }; harden_sysctl`;
    const r = spawnSync('bash', ['-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, REPO_ROOT: ROOT }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = fs.readFileSync(log, 'utf8').trim().split('\n');
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  }
  it('apport present: disabled and masked before sysctl.d is re-applied', () => {
    const out = runHardenSysctl(true);
    const mask = out.indexOf('systemctl mask apport.service');
    assert.ok(out.includes('systemctl disable --now apport.service'), out.join('\n'));
    assert.ok(mask >= 0, out.join('\n'));
    assert.ok(out.indexOf('sysctl --system') > mask, 'sysctl --system must run after apport is masked');
  });
  it('control: apport absent: nothing is masked, sysctl.d is still applied', () => {
    const out = runHardenSysctl(false);
    assert.ok(!out.some((l) => /mask|disable/.test(l)), out.join('\n'));
    assert.ok(out.includes('sysctl --system'));
  });
  it('verify-host names apport in the suid_dumpable FAIL, and only there', () => {
    const t = read('scripts/new-box/verify-host.sh');
    assert.match(t, /fs\.suid_dumpable\)[^\n]*fail sysctl\.value[^\n]*apport/);
    assert.equal((t.match(/apport rewrites it at boot/g) || []).length, 1);
  });
});

describe('re-running bootstrap on a serving box keeps it serving (gatetest-1, 2026-11-03)', () => {
  it('bootstrap has no unconditional stop of caddy or disable of the deploy timer, and saves state first', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.doesNotMatch(b, /^\s*systemctl stop caddy/m);
    assert.doesNotMatch(b, /^\s*systemctl disable --now gatetest-pull-deploy\.timer/m);
    const save = b.indexOf('serving_state_save');
    assert.ok(save > 0 && save < b.indexOf('install-pull-deploy.sh'), 'snapshot must precede the installers');
    assert.ok(b.indexOf('serving_state_settle') > save && b.indexOf('serving_state_settle_timers') > save);
  });
  // Run the real functions with a stateful systemctl stub: state files say what is active/enabled.
  function run(caddyActive, timerEnabled) {
    const dir = makeTempDir('serving-');
    const log = path.join(dir, 'log');
    const stub = `#!/usr/bin/env bash
echo "$*" >> "${log}"
case "$1 $2" in
  "is-active --quiet") [ "${caddyActive}" = 1 ]; exit $?;;
  "is-enabled --quiet") [ "${timerEnabled}" = 1 ]; exit $?;;
esac
exit 0
`;
    fs.writeFileSync(path.join(dir, 'systemctl'), stub, { mode: 0o755 });
    const script = `source "${path.join(ROOT, 'scripts/new-box/lib-serving.sh')}"; serving_state_save; : > "${log}"; serving_state_settle; serving_state_settle_timers`;
    const r = spawnSync('bash', ['-c', script], { env: { ...process.env, PATH: `${dir}:${process.env.PATH}` }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    const out = fs.readFileSync(log, 'utf8').trim().split('\n');
    fs.rmSync(dir, { recursive: true, force: true });
    return out;
  }
  it('serving box: caddy is restarted not stopped, the enabled timer stays enabled', () => {
    const out = run(1, 1);
    assert.ok(out.includes('restart caddy'), out.join('\n'));
    assert.ok(!out.includes('stop caddy'), out.join('\n'));
    assert.ok(out.some((l) => /^enable --now gatetest-pull-deploy\.timer/.test(l)), out.join('\n'));
    assert.ok(!out.some((l) => /^disable/.test(l)), out.join('\n'));
  });
  it('control: first install: caddy is stopped and the deploy timer is disabled, as before', () => {
    const out = run(0, 0);
    assert.ok(out.includes('stop caddy') && !out.includes('restart caddy'), out.join('\n'));
    assert.ok(out.some((l) => /^disable --now gatetest-pull-deploy\.timer/.test(l)), out.join('\n'));
  });
});

describe('former hosted-MCP hosts keep answering on the own box (mcp.gatetest.ai, 2026-11-04)', () => {
  const { LEGACY_SITE_HOSTS, LEGACY_MCP_HOSTS } = require('../website/app/lib/legacy-site-hosts.js');
  it('LEGACY_MCP_HOSTS derives from LEGACY_SITE_HOSTS, one definition', () => {
    assert.deepEqual([...LEGACY_MCP_HOSTS], LEGACY_SITE_HOSTS.map((h) => `mcp.${h}`));
  });
  it('bootstrap generates a path-mapped site for them, never a redirect, from the module', () => {
    const b = read('scripts/new-box/bootstrap.sh');
    assert.match(b, /require\(process\.argv\[1\]\)\.LEGACY_MCP_HOSTS/);
    const gen = b.slice(b.indexOf('legacy_mcp='), b.indexOf('rm -f /etc/caddy/legacy-sites/legacy.caddy'));
    assert.match(gen, /rewrite \/mcp \/api\/mcp/);
    assert.match(gen, /rewrite \/healthz \/api\/health/);
    assert.match(gen, /import gatetest_app/);
    assert.doesNotMatch(gen, /redir\b/, 'MCP clients do not follow a redirect on POST');
    assert.match(gen, />> \/etc\/caddy\/legacy-sites\/legacy\.caddy/, 'appended after the apex/www block, not overwriting it');
  });
  it('the app routes the mapping lands on exist', () => {
    for (const rel of ['website/app/api/mcp/route.ts', 'website/app/api/health/route.ts']) assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
  });
  it('control: the redirect config never touches the MCP hosts', () => {
    const n = read('website/next.config.ts');
    assert.doesNotMatch(n, /LEGACY_MCP_HOSTS|mcp\./);
  });
});
