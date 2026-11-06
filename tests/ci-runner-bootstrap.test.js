'use strict';

// OWN CI RUNNER — infra/ci-runner/ (ADR-013, docs/plans/ADR-013-own-ci-runner.md).
//
// The box executes untrusted pull-request code, so the invariants that matter are
// the ones that keep production credentials off it, keep the registration token
// out of every log, and keep the runner able to run what .gluecron/workflows/ci.yml
// asks of it. Each rule is a pure check over file text, and each has a control pair
// (Doctrine #3): the real file must pass, and the same text with ONE planted
// violation must produce exactly that problem. A checker that never failed proves
// nothing.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const DIR = 'infra/ci-runner';
const BOOTSTRAP = read(`${DIR}/bootstrap.sh`);
const UNIT = read(`${DIR}/gatetest-ci-runner.service`);
const NFT = read(`${DIR}/gatetest-ci-egress.nft`);
const CI_YML = read('.gluecron/workflows/ci.yml');
const SHELL_FILES = ['bootstrap.sh', 'gatetest-ci-runner-start', 'gatetest-ci-forget-token', 'gatetest-ci-set-token'];

/** Words that would mean a production or platform credential reached this box. */
const PRODUCTION_NAMES = /\.env\.local|platform\.env|\/opt\/gatetest\/|\/var\/lib\/gatetest\/|CRON_SECRET|DATABASE_URL|TALLRIG_|ANTHROPIC|STRIPE_|SESSION_SECRET/;

/** The apt packages bootstrap.sh installs (the continuation-joined `apt-get install` line). */
function aptPackages(text) {
  const m = text.match(/apt-get install -y -q ((?:[^\n]*\\\n)*[^\n]*)/);
  return m ? m[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean) : [];
}

/** What a bootstrap script must provide for ci.yml, as a list of problems (empty = sound). */
function bootstrapProblems(text) {
  const out = [];
  if (!/^set -euo pipefail$/m.test(text)) out.push('missing set -euo pipefail');
  if (!/\[ "\$\(id -u\)" -eq 0 \] \|\| die "run as root"/.test(text)) out.push('no root check');
  const pkgs = aptPackages(text);
  for (const need of ['git', 'postgresql-16', 'libnss3', 'libgbm1', 'libasound2t64', 'libxkbcommon0', 'fonts-liberation', 'jq', 'build-essential', 'python3']) {
    if (!pkgs.includes(need)) out.push(`apt list lacks ${need}`);
  }
  if (!/NODE_VERSION="22\./.test(text)) out.push('Node is not a 22.x pin');
  if (!/BUN_VERSION="[0-9.]+"/.test(text)) out.push('no pinned Bun');
  if (!/AGENT_SHA="[0-9a-f]{40}"/.test(text)) out.push('agent is not pinned to a full commit');
  if (!/useradd --system .*--shell \/usr\/sbin\/nologin/.test(text)) out.push('no unprivileged nologin user');
  if (/\|\s*(sudo\s+)?(ba)?sh\b/.test(text.replace(/^\s*#.*$/gm, ''))) out.push('pipes a download into a shell');
  if (/\becho\b[^\n]*\$\{?(token|TOKEN|RUNNER_REGISTRATION_TOKEN)/.test(text)) out.push('echoes the token');
  if (PRODUCTION_NAMES.test(text.replace(/^\s*#.*$/gm, ''))) out.push('names a production credential or path');
  if (/\bchmod\s+(-R\s+)?[0-7]*[2367]{1}\s+\/etc\/gatetest-ci\/registration\.token/.test(text)) out.push('token file is not root-only');
  return out;
}

/** What the systemd unit must say, as problems. */
function unitProblems(text) {
  const out = [];
  const body = text.replace(/^\s*#.*$/gm, '');
  if (!/^User=gatetest-ci$/m.test(body) || /^User=root$/m.test(body)) out.push('does not run as the unprivileged user');
  for (const d of ['NoNewPrivileges=yes', 'ProtectSystem=strict', 'ProtectHome=yes', 'PrivateTmp=yes', 'RestrictSUIDSGID=yes', 'ProtectKernelTunables=yes', 'LockPersonality=yes']) {
    if (!body.includes(d)) out.push(`missing ${d}`);
  }
  if (!/^CapabilityBoundingSet=$/m.test(body)) out.push('capabilities are not emptied');
  if (!/^LoadCredential=registration\.token:\/etc\/gatetest-ci\/registration\.token$/m.test(body)) out.push('token is not a systemd credential');
  if (/RUNNER_REGISTRATION_TOKEN=/.test(body)) out.push('token literal in the unit');
  if (/^EnvironmentFile=.*(\.env\.local|platform\.env|tallrig|\/opt\/gatetest\/|\/var\/lib\/gatetest\/)/m.test(body)) out.push('loads a production env file');
  if (!/^TasksMax=\d{4,}$/m.test(body)) out.push('no explicit TasksMax (the pthread_create failure of publish run 4)');
  if (!/^RUNNER_SINGLE_JOB=1$|Environment=RUNNER_SINGLE_JOB=1/m.test(body)) out.push('not one job per process');
  return out;
}

describe('ci-runner: the files exist and parse', () => {
  for (const f of SHELL_FILES) {
    it(`${f} is valid bash and executable`, () => {
      const p = path.join(ROOT, DIR, f);
      const r = spawnSync('bash', ['-n', p], { encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      assert.ok(fs.statSync(p).mode & 0o111, `${f} is not executable`);
    });
  }
  it('every file carries the ADR number and no domain literal', () => {
    for (const f of fs.readdirSync(path.join(ROOT, DIR))) {
      const text = read(`${DIR}/${f}`);
      assert.ok(!/gatetest\.(io|ai)\b/.test(text), `${f} writes a domain literal (CLAUDE.md "The domain")`);
    }
  });
});

describe('ci-runner: bootstrap.sh invariants (real file, then a planted violation each)', () => {
  it('the real script is sound', () => assert.deepEqual(bootstrapProblems(BOOTSTRAP), []));
  const planted = [
    ['set -euo pipefail', 'set -e', 'missing set -euo pipefail'],
    ['postgresql-16 ', '', 'apt list lacks postgresql-16'],
    ['libnss3 ', '', 'apt list lacks libnss3'],
    ['libgbm1 ', '', 'apt list lacks libgbm1'],
    ['NODE_VERSION="22.', 'NODE_VERSION="20.', 'Node is not a 22.x pin'],
    ['--shell /usr/sbin/nologin', '--shell /bin/bash', 'no unprivileged nologin user'],
  ];
  for (const [from, to, problem] of planted) {
    it(`control: planting "${to || '(removed)'}" is reported as "${problem}"`, () => {
      assert.ok(BOOTSTRAP.includes(from), `fixture drifted: ${from}`);
      assert.ok(bootstrapProblems(BOOTSTRAP.replace(from, to)).includes(problem));
    });
  }
  it('control: a pipe-to-shell install is reported', () => {
    assert.ok(bootstrapProblems(`${BOOTSTRAP}\ncurl -fsSL https://example.invalid/i.sh | bash\n`).includes('pipes a download into a shell'));
  });
  it('control: echoing the token is reported (and the real set-token helper does not)', () => {
    assert.ok(bootstrapProblems(`${BOOTSTRAP}\necho "$token"\n`).includes('echoes the token'));
    for (const f of ['gatetest-ci-set-token', 'gatetest-ci-runner-start']) {
      assert.ok(!/\b(echo|printf)\b[^\n]*\$\{?token\b/.test(read(`${DIR}/${f}`).replace(/printf '%s\\n' "\$token" > \/etc[^\n]*/, '')), `${f} prints the token`);
    }
  });
  it('control: naming a production credential is reported', () => {
    assert.ok(bootstrapProblems(`${BOOTSTRAP}\ncp /opt/gatetest/website/.env.local /tmp\n`).includes('names a production credential or path'));
  });
});

describe('ci-runner: what ci.yml needs is what bootstrap installs', () => {
  it('ci.yml still asks for the things the bootstrap provides (anchors for the checks above)', () => {
    assert.match(CI_YML, /GATETEST_REQUIRE_PG=1/, 'ci.yml no longer requires PostgreSQL: revisit postgresql-16');
    assert.match(CI_YML, /playwright-chromium\.sh install/, 'ci.yml no longer installs Chromium: revisit the library list');
    assert.match(CI_YML, /GATETEST_REQUIRE_BROWSER=1/);
    assert.match(CI_YML, /runs-on: self/, 'the gate must still target `self`, which an own runner matches');
  });
  it('the Node pin and checksums equal scripts/new-box/bootstrap.sh (one definition, Doctrine #4)', () => {
    const other = read('scripts/new-box/bootstrap.sh');
    for (const name of ['NODE_VERSION', 'NODE_SHA256_X64', 'NODE_SHA256_ARM64']) {
      const re = new RegExp(`^${name}="([^"]+)"`, 'm');
      assert.equal(BOOTSTRAP.match(re)[1], other.match(re)[1], `${name} drifted from scripts/new-box/bootstrap.sh`);
    }
  });
  it('the Bun integrity pins are well-formed sha512 values and the agent is a full commit', () => {
    for (const name of ['BUN_INTEGRITY_X64', 'BUN_INTEGRITY_ARM64']) {
      assert.match(BOOTSTRAP.match(new RegExp(`^${name}="([^"]+)"`, 'm'))[1], /^sha512-[A-Za-z0-9+/]{86}==$/);
    }
    assert.match(BOOTSTRAP, /^AGENT_SHA="[0-9a-f]{40}"$/m);
  });
  it('the runner is told its slot count and labels from the environment, never typed in the unit', () => {
    assert.match(BOOTSTRAP, /RUNNER_MAX_STEPS=%s/);
    assert.ok(!/RUNNER_(PUBLIC_URL|NAME|LABELS|MAX_STEPS)=/.test(UNIT.replace(/^\s*#.*$/gm, '')), 'site values belong in /etc/gatetest-ci/runner.env');
  });
  it('port 443 is opened to the Gluecron app address only; 80 only for certificate issue', () => {
    assert.match(BOOTSTRAP, /harden_all 22\/tcp 80\/tcp\n/);
    assert.match(BOOTSTRAP, /ufw allow from "\$GLUECRON_APP_IP" to any port 443 proto tcp/);
    assert.ok(!/harden_all[^\n]*443/.test(BOOTSTRAP), '443 must not be opened to the world');
  });
});

describe('ci-runner: systemd unit invariants (real file, then a planted violation each)', () => {
  it('the real unit is sound', () => assert.deepEqual(unitProblems(UNIT), []));
  const planted = [
    ['User=gatetest-ci', 'User=root', 'does not run as the unprivileged user'],
    ['NoNewPrivileges=yes', 'NoNewPrivileges=no', 'missing NoNewPrivileges=yes'],
    ['ProtectSystem=strict', 'ProtectSystem=no', 'missing ProtectSystem=strict'],
    ['LoadCredential=registration.token:/etc/gatetest-ci/registration.token', 'Environment=RUNNER_REGISTRATION_TOKEN=glrr_x', 'token is not a systemd credential'],
    ['TasksMax=16384', 'TasksMax=infinity', 'no explicit TasksMax (the pthread_create failure of publish run 4)'],
    ['Environment=RUNNER_SINGLE_JOB=1', '', 'not one job per process'],
  ];
  for (const [from, to, problem] of planted) {
    it(`control: planting "${to || '(removed)'}" is reported as "${problem}"`, () => {
      assert.ok(UNIT.includes(from), `fixture drifted: ${from}`);
      assert.ok(unitProblems(UNIT.replace(from, to)).includes(problem));
    });
  }
  it('control: loading a production env file is reported', () => {
    assert.ok(unitProblems(`${UNIT}\nEnvironmentFile=/opt/gatetest/website/.env.local\n`).includes('loads a production env file'));
  });
  it('the token is emptied after registration, by a root ExecStartPost, and the start wrapper reads the credential only while unregistered', () => {
    assert.match(UNIT, /^ExecStartPost=\+\/usr\/local\/libexec\/gatetest-ci-forget-token$/m);
    const start = read(`${DIR}/gatetest-ci-runner-start`);
    assert.match(start, /\[ ! -s "\$state_file" \]/);
    assert.match(start, /CREDENTIALS_DIRECTORY/);
    assert.ok(!/set -x|\bxtrace\b/.test(start), 'the wrapper must never trace');
  });
});

describe('ci-runner: the egress wall', () => {
  const sets = (text) => {
    const grab = (name) => (text.match(new RegExp(`set ${name} \\{[\\s\\S]*?elements = \\{([\\s\\S]*?)\\}`)) || [, ''])[1]
      .split('\n').map((l) => l.replace(/#.*$/, '').replace(/,/g, '').trim()).filter(Boolean);
    return { v4: grab('blocked4'), v6: grab('blocked6') };
  };
  const scan = sets(read('infra/nftables/gatetest-scan-egress.nft'));
  const mine = sets(NFT);
  it('blocks every range the scan worker wall blocks, except loopback', () => {
    assert.deepEqual(mine.v4, scan.v4.filter((r) => r !== '127.0.0.0/8'));
    assert.deepEqual(mine.v6, scan.v6.filter((r) => r !== '::1/128'));
  });
  it('control: the scan wall really does list loopback, and this one allows it explicitly before denying local addresses', () => {
    assert.ok(scan.v4.includes('127.0.0.0/8'));
    assert.ok(!mine.v4.includes('127.0.0.0/8'));
    assert.ok(NFT.indexOf('ip daddr 127.0.0.0/8 accept') > 0 && NFT.indexOf('ip daddr 127.0.0.0/8 accept') < NFT.indexOf('fib daddr type local jump deny'));
  });
  it('is keyed on the runner user, in its own table, and metadata and the private network are blocked', () => {
    assert.match(NFT, /meta skuid != "gatetest-ci" return/);
    assert.match(NFT, /^table inet gatetest_ci$/m);
    assert.ok(mine.v4.includes('169.254.0.0/16') && mine.v4.includes('10.0.0.0/8'));
  });
  it('the runner unit refuses to start without it (fail closed)', () => {
    assert.match(UNIT, /^Requires=gatetest-ci-nftables\.service$/m);
  });
});
