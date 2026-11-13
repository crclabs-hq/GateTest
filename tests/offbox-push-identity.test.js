'use strict';
/**
 * The nightly backup's off-box push must name its own identity and known_hosts
 * (OpenSSH takes ~/.ssh from the passwd home of the postgres user, never from
 * $HOME: measured 2026-11-14, "Host key verification failed" on gatetest-1),
 * must say WHY a push failed, and the enrol tool must prove the push works and
 * leave the box as it was when it does not. Everything runs against stubs on
 * PATH and temp dirs: no database, no network, no real key.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { makeTempDir } = require('./helpers/tmp-dir');

const ROOT = path.join(__dirname, '..');
const BACKUP = path.join(ROOT, 'scripts/gatetest-db-backup.sh');
const ENROLL = path.join(ROOT, 'scripts/new-box/offbox-enroll.sh');
const FPR = 'A'.repeat(40);

function stub(dir, name, body) {
  fs.writeFileSync(path.join(dir, name), `#!/bin/bash\n${body}\n`, { mode: 0o755 });
}

// ssh stub: logs argv (one line per call), reads stdin on put, answers from env.
const SSH_STUB = `
echo "$*" >> "$STUB_LOG"
cmd="\${@: -1}"
case "$cmd" in
  put*)
    shasum -a 256 | cut -d' ' -f1 > "$STUB_DIR/put.sha"
    [ -z "\${STUB_PUT_ERR:-}" ] || echo "$STUB_PUT_ERR" >&2
    exit "\${STUB_PUT_RC:-0}" ;;
  sha256*)
    [ -z "\${STUB_SHA_ERR:-}" ] || echo "$STUB_SHA_ERR" >&2
    if [ -n "\${STUB_SHA:-}" ]; then echo "$STUB_SHA"; else cat "$STUB_DIR/put.sha" 2>/dev/null; fi
    exit "\${STUB_SHA_RC:-\${STUB_SSH_RC:-0}}" ;;
esac
exit "\${STUB_SSH_RC:-0}"`;

function backupRig({ key = true, known = true, knownEmpty = false } = {}) {
  const dir = makeTempDir('gt-offbox-');
  const bin = path.join(dir, 'bin'); const state = path.join(dir, 'state'); const out = path.join(dir, 'out');
  for (const d of [bin, path.join(state, '.ssh'), out]) fs.mkdirSync(d, { recursive: true });
  if (key) fs.writeFileSync(path.join(state, '.ssh/id_ed25519'), 'KEY\n');
  if (known) fs.writeFileSync(path.join(state, '.ssh/known_hosts'), knownEmpty ? '' : 'host ssh-ed25519 AAAA\n');
  stub(bin, 'ssh', SSH_STUB);
  stub(bin, 'psql', 'case " $* " in *" -d gatetest "*) echo SNAP1; cat >/dev/null;; esac; exit 0');
  stub(bin, 'pg_dump', 'head -c 4096 /dev/zero');
  stub(bin, 'pg_restore', 'exit 0');
  stub(bin, 'gpg', 'o=""; while [ $# -gt 0 ]; do [ "$1" = --output ] && o="$2"; shift; done; [ -z "$o" ] || cat > "$o"; exit 0');
  stub(dir, 'fp.sh', 'printf "public.t\\t1\\n"');
  const log = path.join(dir, 'ssh.log');
  const env = {
    ...process.env, PATH: `${bin}:${process.env.PATH}`, GATETEST_DB_OSUSER: '', GATETEST_BACKUP_DIR: out,
    GATETEST_FINGERPRINT_SCRIPT: path.join(dir, 'fp.sh'), GATETEST_BACKUP_STATE_DIR: state,
    OFFBOX_HOST: 'backup.invalid', OFFBOX_GPG_RECIPIENT: FPR, STUB_LOG: log, STUB_DIR: dir,
  };
  const run = (extra = {}) => {
    const r = spawnSync('bash', [BACKUP], { env: { ...env, ...extra }, encoding: 'utf8', timeout: 60000 });
    const sp = path.join(out, 'OFFBOX_STATE');
    return { r, state: fs.existsSync(sp) ? fs.readFileSync(sp, 'utf8').trim() : null, calls: fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n') : [], statePath: state };
  };
  return { run, state, out };
}

describe('backup push identity (off-box)', () => {
  it('pushes with the key, known_hosts and strict host checking named explicitly; a matching sha256 writes ok', () => {
    const { run, state } = backupRig();
    const { r, state: st, calls } = run();
    assert.equal(r.status, 0, r.stderr);
    assert.equal(st, 'ok');
    assert.ok(calls.length >= 2, 'put then sha256');
    for (const c of calls) {
      assert.ok(c.includes(`-i ${state}/.ssh/id_ed25519`), c);
      assert.ok(c.includes('IdentitiesOnly=yes'), c);
      assert.ok(c.includes(`UserKnownHostsFile=${state}/.ssh/known_hosts`), c);
      assert.ok(c.includes('StrictHostKeyChecking=yes'), c);
      assert.ok(c.includes('BatchMode=yes'), c);
      assert.doesNotMatch(c, /accept-new|StrictHostKeyChecking=no/);
    }
  });

  it('missing, or empty, key material is not_checked with a plain reason and ssh is never called', () => {
    const cases = [
      [{ key: false }, /^not_checked push key missing: run gatetest-offbox-enroll$/],
      [{ known: false }, /^not_checked backup server host key not enrolled: run gatetest-offbox-enroll$/],
      [{ knownEmpty: true }, /^not_checked backup server host key not enrolled/],
    ];
    for (const [opts, re] of cases) {
      const { run } = backupRig(opts);
      const { r, state, calls } = run();
      assert.equal(r.status, 0, 'unenrolled is reported, not a red unit');
      assert.match(state, re);
      assert.deepEqual(calls, [], 'no ssh attempted');
    }
  });

  it('each failure carries its cause in OFFBOX_STATE', () => {
    const cases = [
      ['Host key verification failed.', 255, /^failed push for \S+: host key verification failed$/],
      ['gatetest-backup@backup.invalid: Permission denied (publickey).', 255, /: permission denied \(push key not authorised on the backup server\)$/],
      ['ssh: connect to host backup.invalid port 22: Connection timed out', 255, /: connection timed out \/ refused$/],
      ['ssh: connect to host backup.invalid port 22: Connection refused', 255, /: connection timed out \/ refused$/],
      ['gatetest-backup-receive: refused: backup box disk is 85% full (limit 80%); free space', 2, /: refused: backup box disk is 85% full \(limit 80%\); free space$/],
      ['something unexpected', 7, /: ssh exit 7$/],
    ];
    for (const [stderr, rc, re] of cases) {
      const { run } = backupRig();
      const { r, state } = run({ STUB_PUT_ERR: stderr, STUB_PUT_RC: String(rc) });
      assert.equal(r.status, 1, 'a configured push that failed turns the unit red');
      assert.match(state, re, stderr);
    }
  });

  it('a mismatching remote sha256 fails with a reason; the reason never contains a key path or the host', () => {
    const m = backupRig();
    const a = m.run({ STUB_SHA: 'deadbeef' });
    assert.match(a.state, /^failed push for \S+: pushed but the sealed file's sha256 differs from the local copy$/);
    const k = backupRig();
    const b = k.run({ STUB_PUT_ERR: `Load key "${k.state}/.ssh/id_ed25519": bad permissions`, STUB_PUT_RC: '255' });
    assert.match(b.state, /: ssh exit 255$/);
    assert.ok(!b.state.includes('id_ed25519') && !b.state.includes(k.state) && !b.state.includes('backup.invalid'), b.state);
  });
});

describe('offbox-enroll proves the push and rolls back on failure', () => {
  function enrollRig({ priorEnv } = {}) {
    const dir = makeTempDir('gt-enrol-');
    const bin = path.join(dir, 'bin'); const state = path.join(dir, 'state');
    fs.mkdirSync(bin); fs.mkdirSync(path.join(state, '.ssh'), { recursive: true });
    fs.writeFileSync(path.join(state, '.ssh/id_ed25519'), 'KEY\n');
    const k = path.join(dir, 'hk');
    const g = spawnSync('ssh-keygen', ['-q', '-t', 'ed25519', '-N', '', '-f', k], { encoding: 'utf8' });
    assert.equal(g.status, 0, g.stderr);
    fs.writeFileSync(path.join(dir, 'scan.txt'), `backup.invalid ${fs.readFileSync(`${k}.pub`, 'utf8')}`);
    const fp = spawnSync('ssh-keygen', ['-lf', path.join(dir, 'scan.txt')], { encoding: 'utf8' }).stdout.split(/\s+/)[1];
    stub(bin, 'ssh-keyscan', `cat "${path.join(dir, 'scan.txt')}"`);
    stub(bin, 'gpg', 'case "$*" in *--list-keys*) echo "fpr:::::::::' + FPR + ':";; esac; exit 0');
    stub(bin, 'ssh', SSH_STUB);
    const pub = path.join(dir, 'recipient.asc'); fs.writeFileSync(pub, 'PUBLIC\n');
    const envf = path.join(dir, 'backup.env');
    if (priorEnv) fs.writeFileSync(envf, priorEnv);
    const log = path.join(dir, 'ssh.log');
    const run = (extra = {}, args = ['backup.invalid', fp, pub, FPR]) => {
      const r = spawnSync('bash', [ENROLL, ...args], {
        env: { ...process.env, PATH: `${bin}:${process.env.PATH}`, GATETEST_ENROLL_UNPRIVILEGED: '1', GATETEST_BACKUP_STATE_DIR: state, GATETEST_BACKUP_ENV: envf, STUB_LOG: log, STUB_DIR: dir, ...extra },
        encoding: 'utf8', timeout: 60000,
      });
      return { r, envf, state, log: fs.existsSync(log) ? fs.readFileSync(log, 'utf8') : '' };
    };
    return { run, envf, state, fp, pub, dir };
  }

  it('success (remote exit 3 = connected, file not found): enrolled, env written, ssh called with the explicit options', () => {
    const e = enrollRig({ priorEnv: 'OTHER=1\n' });
    const o = e.run({ STUB_SSH_RC: '3' });
    assert.equal(o.r.status, 0, o.r.stderr);
    assert.match(o.r.stdout, /^enrolled:/m);
    assert.equal(fs.readFileSync(e.envf, 'utf8'), `OTHER=1\nOFFBOX_HOST=backup.invalid\nOFFBOX_GPG_RECIPIENT=${FPR}\n`);
    assert.ok(fs.statSync(path.join(e.state, '.ssh/known_hosts')).size > 0);
    assert.ok(o.log.includes(`-i ${e.state}/.ssh/id_ed25519`) && o.log.includes('IdentitiesOnly=yes') && o.log.includes('StrictHostKeyChecking=yes'), o.log);
    assert.ok(o.log.includes('sha256 gatetest-00000000T000000Z.dump.gz.gpg'), o.log);
  });

  it('ssh exit 255: fails with a message, no enrolled line, and the previous env file is restored', () => {
    const e = enrollRig({ priorEnv: 'OTHER=1\n' });
    const o = e.run({ STUB_SSH_RC: '255', STUB_PUT_ERR: '' }, undefined);
    assert.equal(o.r.status, 1);
    assert.doesNotMatch(o.r.stdout, /enrolled/);
    assert.match(o.r.stderr, /the push does not work as the postgres user \(ssh exit 255\)/);
    assert.match(o.r.stderr, /not enrolled/);
    assert.equal(fs.readFileSync(e.envf, 'utf8'), 'OTHER=1\n');
    assert.ok(!fs.existsSync(path.join(e.state, '.ssh/known_hosts')), 'known_hosts put back (absent before)');
  });

  it('a failed first enrolment leaves no env file at all', () => {
    const e = enrollRig();
    const o = e.run({ STUB_SSH_RC: '255' });
    assert.equal(o.r.status, 1);
    assert.ok(!fs.existsSync(e.envf));
    assert.match(o.r.stderr, /rolled back/);
  });

  it('an unreadable or missing recipient key file is one clear line, exit 1, nothing written', () => {
    const e = enrollRig();
    const o = e.run({ STUB_SSH_RC: '3' }, ['backup.invalid', e.fp, path.join(e.dir, 'nowhere/recipient.asc'), FPR]);
    assert.equal(o.r.status, 1);
    assert.match(o.r.stderr.trim(), /^cannot read the recipient public key file .*: not enrolled$/);
    assert.equal(o.r.stderr.trim().split('\n').length, 1);
    assert.ok(!fs.existsSync(e.envf));
  });

  it('no push key: fails before touching anything', () => {
    const e = enrollRig();
    fs.rmSync(path.join(e.state, '.ssh/id_ed25519'));
    const o = e.run({ STUB_SSH_RC: '3' });
    assert.equal(o.r.status, 1);
    assert.match(o.r.stderr, /no push key at .*: not enrolled/);
    assert.ok(!fs.existsSync(e.envf));
  });
});
