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
  it('removes an old gt-migrate dir and keeps a fresh one and unrelated dirs', () => {
    const fs = require('node:fs');
    const os = require('node:os');
    const old = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-migrate-'));
    const fresh = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-migrate-'));
    const other = fs.mkdtempSync(path.join(os.tmpdir(), 'unrelated-'));
    const dayAgo = new Date(Date.now() - 2 * 86400000);
    fs.utimesSync(old, dayAgo, dayAgo);
    const said = [];
    sweepStaleDumps((l) => said.push(l));
    assert.ok(!fs.existsSync(old));
    assert.ok(said.some((l) => l.includes(old)));
    assert.ok(fs.existsSync(fresh) && fs.existsSync(other));
    fs.rmSync(fresh, { recursive: true }); fs.rmSync(other, { recursive: true });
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
