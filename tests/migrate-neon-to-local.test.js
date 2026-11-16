'use strict';

// Pure parts of scripts/migrate/neon-to-local.js: no database needed.
// The end-to-end run on a real PostgreSQL is tests/heavy/neon-to-local-migrate-pg.test.js.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const DIR = path.join(__dirname, '..', 'scripts', 'migrate');
const { connEnv, secretsOf, redactor, majorOfToolVersion, majorOfVersionNum } = require(path.join(DIR, 'lib', 'pg-tools.js'));
const { compareFacts, nextIsSafe, compareCatalog } = require(path.join(DIR, 'lib', 'verify.js'));
const { missingExtensions, sweepStaleDumps } = require(path.join(DIR, 'neon-to-local.js'));

const URL_A = 'postgresql://app_user:s3cr3t%40pw@ep-cool-1234.example-host.test:5432/appdb?sslmode=require';

describe('connection URLs become libpq env, never argv', () => {
  it('splits user, password, host, db and ssl mode (decoding %40)', () => {
    const e = connEnv(URL_A);
    assert.equal(e.PGUSER, 'app_user');
    assert.equal(e.PGPASSWORD, 's3cr3t@pw');
    assert.equal(e.PGHOST, 'ep-cool-1234.example-host.test');
    assert.equal(e.PGDATABASE, 'appdb');
    assert.equal(e.PGSSLMODE, 'require');
    assert.match(e.PGOPTIONS, /timezone=UTC/);
  });
  it('control: a non-postgres URL and a URL with no database are refused', () => {
    assert.throws(() => connEnv('https://example.test/db'), /postgresql/);
    assert.throws(() => connEnv('postgresql://u:p@h/'), /no database/);
    assert.throws(() => connEnv('not a url'), /not a valid/);
  });
  it('the redactor removes URL, host and password from tool output', () => {
    const redact = redactor(secretsOf([URL_A]));
    const noisy = `connection to server at "ep-cool-1234.example-host.test" failed for ${URL_A} password s3cr3t@pw`;
    const clean = redact(noisy);
    for (const s of ['ep-cool-1234', 's3cr3t', 'app_user']) assert.ok(!clean.includes(s), `leaked ${s}`);
    assert.ok(redact('plain text').includes('plain text'), 'control: unrelated text survives');
  });
});

describe('connection parameters are mapped or refused, never dropped', () => {
  it('maps channel_binding and the ssl files to libpq variables', () => {
    const e = connEnv('postgresql://u:p@db.example-host.test/d?sslmode=verify-full&channel_binding=require&sslrootcert=/etc/ca.pem');
    assert.equal(e.PGCHANNELBINDING, 'require');
    assert.equal(e.PGSSLMODE, 'verify-full');
    assert.equal(e.PGSSLROOTCERT, '/etc/ca.pem');
  });
  it('control: an unknown parameter (including options) is refused naming it', () => {
    assert.throws(() => connEnv('postgresql://u:p@h.test/d?options=-csearch_path%3Dx'), /"options" is not supported/);
    assert.throws(() => connEnv('postgresql://u:p@h.test/d?target_session_attrs=any'), /target_session_attrs/);
  });
  it('a pooled Neon host is refused with a message to use the direct URL; the direct host passes', () => {
    assert.throws(() => connEnv('postgresql://u:p@ep-cool-1234-pooler.eu-west-2.aws.example.test/d'), /pooled endpoint.*direct/);
    assert.doesNotThrow(() => connEnv('postgresql://u:p@ep-cool-1234.eu-west-2.aws.example.test/d'));
  });
  it('the CLI exits 2 on a pooled source without echoing the host', () => {
    const r = spawnSync(process.execPath, [path.join(DIR, 'neon-to-local.js'), '--dry-run'], { env: { PATH: process.env.PATH, SOURCE_DATABASE_URL: 'postgresql://u:p@ep-zz-pooler.h.test/d' }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /direct, non-pooled/);
    assert.ok(!r.stderr.includes('ep-zz'));
  });
});

describe('version and extension guards', () => {
  it('reads majors from server_version_num and pg_dump --version', () => {
    assert.equal(majorOfVersionNum('160004'), 16);
    assert.equal(majorOfToolVersion('pg_dump (PostgreSQL) 17.2 (Debian)'), 17);
    assert.equal(majorOfToolVersion('pg_dump (PostgreSQL) 16.15 (Homebrew)'), 16);
  });
  it('a source extension the target lacks is named; present ones are not', () => {
    assert.deepEqual(missingExtensions(['pgcrypto', 'vector'], ['pgcrypto', 'plpgsql']), ['vector']);
    assert.deepEqual(missingExtensions(['pgcrypto'], ['pgcrypto']), []);
  });
});

describe('comparison and sequence rules', () => {
  const f = (rows, fp) => ({ rows, indexes: 2, fingerprint: fp });
  it('identical facts compare clean', () => {
    assert.deepEqual(compareFacts({ 'public.a': f(3, 'x') }, { 'public.a': f(3, 'x') }), []);
  });
  it('control: each kind of difference names its table', () => {
    const src = { 'public.a': f(3, 'x'), 'public.b': f(1, 'y'), 'public.c': f(1, 'z'), 'public.d': f(1, 'w') };
    const tgt = { 'public.a': f(4, 'x'), 'public.b': f(1, 'DIFF'), 'public.d': f(1, 'w'), 'public.e': f(0, 'q') };
    const bad = compareFacts(src, tgt);
    const by = Object.fromEntries(bad.map((x) => [x.table, x.why]));
    assert.match(by['public.a'], /row count/);
    assert.match(by['public.b'], /fingerprint/);
    assert.match(by['public.c'], /missing/);
    assert.match(by['public.e'], /extra/);
    assert.equal(by['public.d'], undefined);
  });
  it('a sequence behind its column is unsafe; ahead, or an empty table, is safe', () => {
    assert.equal(nextIsSafe({ max: 10, last: 10, start: 1, inc: 1 }), true);
    assert.equal(nextIsSafe({ max: 10, last: 9, start: 1, inc: 1 }), false);
    assert.equal(nextIsSafe({ max: 10, last: null, start: 1, inc: 1 }), false);
    assert.equal(nextIsSafe({ max: null, last: null, start: 1, inc: 1 }), true);
  });
});

describe('big sequences and catalog counts', () => {
  it('compares beyond 2^53 exactly (next is ...993, which Number() cannot represent)', () => {
    const seq = (max) => ({ max, last: '9007199254740992', start: '1', inc: '1' });
    assert.equal(nextIsSafe(seq('9007199254740992')), true);
    assert.equal(nextIsSafe(seq('9007199254740993')), false);
    assert.equal(nextIsSafe(seq('9007199254740994')), false);
  });
  it('catalog differences name the schema and kind; equal catalogs are clean', () => {
    assert.deepEqual(compareCatalog({ 'public views': '2' }, { 'public views': '2' }), []);
    const bad = compareCatalog({ 'public constraints': '5', 'public views': '1' }, { 'public constraints': '4' });
    assert.deepEqual(bad.map((x) => x.table).sort(), ['public constraints', 'public views']);
  });
});

describe('stale dump sweep', () => {
  const fs = require('node:fs');
  const os = require('node:os');
  const { staleDumpKind } = require(path.join(DIR, 'lib', 'pg-tools.js'));
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-base-'));
  const old = new Date(Date.now() - 2 * 86400000);
  const mk = (name, kind) => {
    const p = path.join(base, name);
    if (kind === 'dir') fs.mkdirSync(p); else if (kind === 'file') fs.writeFileSync(p, 'x'); else fs.symlinkSync(path.join(base, 'target-dir'), p);
    if (kind === 'link') fs.lutimesSync(p, old, old); else fs.utimesSync(p, old, old);
    return p;
  };
  it('removes only old, real, own, correctly named directories and links; never a file or link target', () => {
    fs.mkdirSync(path.join(base, 'target-dir'));
    fs.writeFileSync(path.join(base, 'target-dir', 'keep.txt'), 'keep');
    const dir = mk('gt-migrate-aB3dE9', 'dir');
    const file = mk('gt-migrate-fFfFfF', 'file');
    const link = mk('gt-migrate-LLLLLL', 'link');
    const badName = mk('gt-migrate-x', 'dir');
    const fresh = path.join(base, 'gt-migrate-fresh1');
    fs.mkdirSync(fresh);
    const said = [];
    sweepStaleDumps((l) => said.push(l), Date.now(), base);
    assert.ok(!fs.existsSync(dir), 'old own dir removed');
    assert.ok(fs.existsSync(file), 'a plain file is never removed');
    assert.ok(!fs.lstatSync(base).isSymbolicLink() && !(() => { try { fs.lstatSync(link); return true; } catch { return false; } })(), 'the link itself is removed');
    assert.equal(fs.readFileSync(path.join(base, 'target-dir', 'keep.txt'), 'utf8'), 'keep', 'the link target is untouched');
    assert.ok(fs.existsSync(badName), 'name must match the mkdtemp shape');
    assert.ok(fs.existsSync(fresh), 'a fresh directory stays');
    assert.ok(said.some((l) => l.includes(dir)));
    fs.rmSync(base, { recursive: true, force: true });
  });
  it('control: another user\'s directory is not ours to remove (uid rule)', () => {
    const b2 = fs.mkdtempSync(path.join(os.tmpdir(), 'sweep-uid-'));
    fs.mkdirSync(path.join(b2, 'gt-migrate-aB3dE9'));
    fs.utimesSync(path.join(b2, 'gt-migrate-aB3dE9'), old, old);
    assert.equal(staleDumpKind(b2, 'gt-migrate-aB3dE9', Date.now(), process.getuid()), 'dir');
    assert.equal(staleDumpKind(b2, 'gt-migrate-aB3dE9', Date.now(), process.getuid() + 1), null);
    fs.rmSync(b2, { recursive: true, force: true });
  });
});

describe('sequence state comparison', () => {
  const { compareSequences } = require(path.join(DIR, 'lib', 'verify.js'));
  it('names a reset sequence, a missing one and an extra one; equal state is clean', () => {
    const a = { 'public.s': '500|1|1|1|9|f', 'public.t': 'not called|1|1|1|9|f' };
    assert.deepEqual(compareSequences(a, { ...a }), []);
    const bad = compareSequences(a, { 'public.s': 'not called|1|1|1|9|f', 'public.u': 'x' });
    assert.deepEqual(bad.map((x) => x.table).sort(), ['public.s', 'public.t', 'public.u']);
  });
});

describe('the CLI refuses without its inputs', () => {
  const cli = path.join(DIR, 'neon-to-local.js');
  it('missing SOURCE_DATABASE_URL exits 2 and prints no URL', () => {
    const r = spawnSync(process.execPath, [cli], { env: { PATH: process.env.PATH }, encoding: 'utf8' });
    assert.equal(r.status, 2);
    assert.match(r.stderr, /SOURCE_DATABASE_URL/);
  });
  it('control: a bad URL value is refused with a clear message, not echoed', () => {
    const r = spawnSync(process.execPath, [cli, '--dry-run'], { env: { PATH: process.env.PATH, SOURCE_DATABASE_URL: 'garbage-value-xyz' }, encoding: 'utf8' });
    assert.notEqual(r.status, 0);
    assert.ok(!r.stderr.includes('garbage-value-xyz'));
  });
});
