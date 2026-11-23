// =============================================================================
// blue-green-restart.sh (kept under its historical name) — the in-place restart
// of the one gatetest-web unit, and the installers around it
// =============================================================================
// Box 161's blue/green cutover (a gatetest-web@<port> template, a Traefik
// dynamic-file switch, a public smoke) was removed with the box (destroyed,
// Craig 2026-11-02). On gatetest-1 the deploy and the secrets apply restart
// the single unit; Caddy retries the upstream across the gap. This file keeps
// the guards that still describe live behaviour: the restart runs for real
// under bash with a stubbed `systemctl` (never by reading the script as
// text), pull-deploy.sh never goes back to a restart hook, nothing retired
// reappears, and the installers install only what exists.
// =============================================================================

const { test } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const ROOT = path.resolve(__dirname, '..');
const DEPLOY_DIR = path.join(ROOT, 'scripts', 'deploy');
const SCRIPT_PATH = path.join(DEPLOY_DIR, 'blue-green-restart.sh');

const HAVE_BASH = spawnSync('bash', ['--version'], { encoding: 'utf8' }).status === 0;
const SKIP = HAVE_BASH ? false : 'bash not available';

// A systemctl stand-in that records every invocation and can be told to fail
// a specific verb/unit combination.
const SYSTEMCTL_STUB = `#!/usr/bin/env bash
: "\${SYSTEMCTL_RECORD_FILE:?}"
echo "$*" >> "$SYSTEMCTL_RECORD_FILE"
VERB="$1"; UNIT="$2"
if [ "\${SYSTEMCTL_FAIL_VERB:-}" = "$VERB" ] && [ "\${SYSTEMCTL_FAIL_UNIT:-}" = "$UNIT" ]; then
  exit 1
fi
exit 0
`;

function writeStub(dir, name, contents) {
  const p = path.join(dir, name);
  fs.writeFileSync(p, contents);
  fs.chmodSync(p, 0o755);
  return p;
}

function readLines(p) {
  if (!fs.existsSync(p)) return [];
  return fs.readFileSync(p, 'utf8').split('\n').filter(Boolean);
}

/** Runs the restart script under bash with a stubbed systemctl on PATH. */
function run(envOverrides = {}) {
  const tmp = makeTempDir('gt-restart-');
  const binDir = path.join(tmp, 'bin');
  fs.mkdirSync(binDir);
  writeStub(binDir, 'systemctl', SYSTEMCTL_STUB);
  const record = path.join(tmp, 'systemctl-calls.log');
  const env = {
    ...process.env,
    PATH: [binDir, process.env.PATH].join(path.delimiter),
    SYSTEMCTL_RECORD_FILE: record,
    ...envOverrides,
  };
  const result = spawnSync('bash', [SCRIPT_PATH], { encoding: 'utf8', env, timeout: 20000 });
  return { result, calls: readLines(record), tmp };
}

for (const f of ['blue-green-restart.sh', 'secrets-apply.sh', 'pull-deploy.sh', 'install-pull-deploy.sh', 'install-secrets.sh', 'deploy-on-box.sh', 'tick.sh']) {
  test(`shell syntax: bash -n ${f}`, { skip: SKIP }, () => {
    const r = spawnSync('bash', ['-n', path.join(DEPLOY_DIR, f)], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
  });
}

test('the restart restarts the one gatetest-web unit in place, and only that', { skip: SKIP }, () => {
  const { result, calls, tmp } = run();
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ['restart gatetest-web']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('control: PULL_DEPLOY_INPLACE_UNIT names another unit and that unit is the one restarted', { skip: SKIP }, () => {
  const { result, calls, tmp } = run({ PULL_DEPLOY_INPLACE_UNIT: 'gatetest-other' });
  try {
    assert.equal(result.status, 0, result.stderr);
    assert.deepEqual(calls, ['restart gatetest-other']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('a failed systemctl restart is a failed restart: non-zero, never a silent success', { skip: SKIP }, () => {
  const { result, calls, tmp } = run({ SYSTEMCTL_FAIL_VERB: 'restart', SYSTEMCTL_FAIL_UNIT: 'gatetest-web' });
  try {
    assert.notEqual(result.status, 0, 'a restart that systemctl refused must not exit 0');
    assert.deepEqual(calls, ['restart gatetest-web']);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('pull-deploy.sh deploys in place: no restart hook, no template probe, no active-port file', () => {
  const script = fs.readFileSync(path.join(DEPLOY_DIR, 'pull-deploy.sh'), 'utf8').replace(/\r\n/g, '\n');
  assert.doesNotMatch(script, /GATETEST_RESTART_CMD/);
  assert.doesNotMatch(script, /gatetest-web@/);
  assert.doesNotMatch(script, /active-port/);
  assert.match(script, /GATETEST_APP_DIR="\$APP_DIR" PULL_DEPLOY_INPLACE=1 bash -s/);
});

test('the 161-only files are gone and nothing under scripts/ still points at them', () => {
  for (const f of ['scripts/deploy/switch-proxy.sh', 'scripts/deploy/systemd/gatetest-web@.service']) {
    assert.equal(fs.existsSync(path.join(ROOT, f)), false, `${f} is the retired box 161 layout`);
  }
  const hits = [];
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) walk(p);
      else if (/\.(sh|js|service|path|timer|conf)$/.test(e.name)) {
        const text = fs.readFileSync(p, 'utf8');
        if (/switch-proxy|gatetest-web@|coolify|PULL_DEPLOY_PROXY_SWITCH_CMD|PULL_DEPLOY_BIND_HOST/.test(text)) hits.push(path.relative(ROOT, p));
      }
    }
  };
  walk(path.join(ROOT, 'scripts'));
  walk(path.join(ROOT, 'infra'));
  assert.deepEqual(hits.filter((h) => !/scripts\/ops\/(doc-truth|retired)/.test(h)), []);
});

test('install-pull-deploy.sh installs only the files that exist (never a template or a proxy switch)', { skip: SKIP }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-install-'));
  try {
    const appDir = path.join(tmp, 'opt-gatetest');
    fs.mkdirSync(path.join(appDir, 'scripts', 'deploy', 'systemd'), { recursive: true });
    for (const f of ['pull-deploy.sh', 'pull-deploy-onfailure.sh', 'blue-green-restart.sh', 'install-pull-deploy.sh']) {
      fs.copyFileSync(path.join(DEPLOY_DIR, f), path.join(appDir, 'scripts', 'deploy', f));
    }
    for (const f of ['gatetest-pull-deploy.service', 'gatetest-pull-deploy-onfailure.service', 'gatetest-pull-deploy.timer']) {
      fs.copyFileSync(path.join(DEPLOY_DIR, 'systemd', f), path.join(appDir, 'scripts', 'deploy', 'systemd', f));
    }
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    writeStub(binDir, 'id', '#!/usr/bin/env bash\necho 0\n');
    writeStub(binDir, 'systemctl', SYSTEMCTL_STUB);
    const r = spawnSync('bash', [path.join(appDir, 'scripts', 'deploy', 'install-pull-deploy.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: [binDir, process.env.PATH].join(path.delimiter), GATETEST_APP_DIR: appDir, SYSTEMCTL_RECORD_FILE: path.join(tmp, 'systemctl-calls.log') },
    });
    // Without real root + /etc/systemd/system this either succeeds (root in CI)
    // or fails on the `cp` into /etc/systemd/system — either way it must get
    // PAST the file-presence check, i.e. never "expected file not found" for a
    // file this checkout no longer ships.
    assert.doesNotMatch(r.stderr || '', /expected file not found/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});

test('control: install-pull-deploy.sh still refuses when a file it does need is missing', { skip: SKIP }, () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-install-'));
  try {
    const appDir = path.join(tmp, 'opt-gatetest');
    fs.mkdirSync(path.join(appDir, 'scripts', 'deploy', 'systemd'), { recursive: true });
    fs.copyFileSync(path.join(DEPLOY_DIR, 'install-pull-deploy.sh'), path.join(appDir, 'scripts', 'deploy', 'install-pull-deploy.sh'));
    const binDir = path.join(tmp, 'bin');
    fs.mkdirSync(binDir);
    writeStub(binDir, 'id', '#!/usr/bin/env bash\necho 0\n');
    const r = spawnSync('bash', [path.join(appDir, 'scripts', 'deploy', 'install-pull-deploy.sh')], {
      encoding: 'utf8',
      env: { ...process.env, PATH: [binDir, process.env.PATH].join(path.delimiter), GATETEST_APP_DIR: appDir },
    });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr || '', /expected file not found/);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
});
