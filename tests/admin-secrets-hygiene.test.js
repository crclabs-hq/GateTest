'use strict';

// =============================================================================
// GT-F.97 (c) — no plaintext `platform.env.bak` (ADR-002 stage 1).
// An apply keeps no backup and deletes the one an earlier version left;
// `platform.env` stays plaintext by design (systemd EnvironmentFile=).
// Control pair: platform.env holds the value; nothing else does.
// =============================================================================

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const LIB = path.join(ROOT, 'website', 'app', 'lib', 'secrets');
const { makeTempDir } = require('./helpers/tmp-dir');
const { createMemoryAdapter } = require('./helpers/secrets-memory-adapter');
const { materialize } = require(path.join(LIB, 'materialize.js'));
const { parseEnvFile } = require(path.join(LIB, 'render-env.js'));
const { createSecretsStore } = require(path.join(LIB, 'store.js'));
const panel = require(path.join(LIB, 'panel.js'));

const WHO = { actor: 'admin', ip: '203.0.113.9' };
const VALUE_A = 'fixture-value-alpha-' + 'q7w8e9r0t1y2';
const VALUE_B = 'fixture-value-bravo-' + 'u3i4o5p6a7s8';

/** Every regular file under dir (names relative to dir) whose bytes contain `needle`. */
function filesHolding(dir, needle) {
  return fs.readdirSync(dir).filter((f) => fs.readFileSync(path.join(dir, f), 'utf8').includes(needle));
}

describe('no plaintext platform.env.bak', () => {
  it('after repeated applies only platform.env holds a fixture value (control: platform.env does)', () => {
    const dir = makeTempDir('gt-hygiene-');
    const file = path.join(dir, 'platform.env');
    assert.equal(materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_A }], path: file }).applied, true);
    assert.equal(materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_B }], path: file }).applied, true);
    assert.deepEqual(filesHolding(dir, VALUE_B), ['platform.env'], 'the live value is in platform.env and nowhere else');
    assert.deepEqual(filesHolding(dir, VALUE_A), [], 'the replaced value is in no file at all');
    assert.equal(parseEnvFile(fs.readFileSync(file, 'utf8')).get('A_TOKEN'), VALUE_B, 'control: platform.env itself still holds the value');
    assert.deepEqual(fs.readdirSync(dir), ['platform.env']);
  });

  it('nothing is ever opened for writing under a .bak name', () => {
    const dir = makeTempDir('gt-hygiene-');
    const file = path.join(dir, 'platform.env');
    const opened = [];
    const spy = new Proxy(fs, {
      get(t, k) {
        const f = t[k];
        return typeof f === 'function' ? (...a) => { if (k === 'openSync' || k === 'writeFileSync' || k === 'copyFileSync' || k === 'renameSync') opened.push(a.map(String).join(' ')); return f.apply(t, a); } : f;
      },
    });
    materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_A }], path: file, fs: spy });
    materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_B }], path: file, fs: spy });
    assert.ok(opened.some((o) => o.includes('.tmp-')), 'control: the spy sees the tmp file being written');
    assert.deepEqual(opened.filter((o) => o.includes('.bak')), []);
  });

  it('a .bak left by an earlier version is deleted on the next apply, and the apply says so', () => {
    const dir = makeTempDir('gt-hygiene-');
    const file = path.join(dir, 'platform.env');
    fs.writeFileSync(file, `A_TOKEN=${VALUE_A}\n`);
    fs.writeFileSync(`${file}.bak`, `A_TOKEN=${VALUE_A}\n`);
    const r = materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_B }], path: file });
    assert.equal(r.applied, true, JSON.stringify(r));
    assert.equal(r.staleBackup, 'removed');
    assert.deepEqual(fs.readdirSync(dir), ['platform.env']);
    // control: a clean directory reports 'none', not 'removed'
    assert.equal(materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_B }], path: file }).staleBackup, 'none');
  });

  it('a .bak that cannot be removed is reported (remove_failed), never hidden, and never fails the apply', () => {
    const dir = makeTempDir('gt-hygiene-');
    const file = path.join(dir, 'platform.env');
    fs.writeFileSync(`${file}.bak`, 'OLD=1\n');
    const stuck = new Proxy(fs, {
      get(t, k) {
        const f = t[k];
        if (k === 'unlinkSync') return (p, ...a) => { if (String(p).endsWith('.bak')) throw Object.assign(new Error('denied'), { code: 'EACCES' }); return f.call(t, p, ...a); };
        return typeof f === 'function' ? f.bind(t) : f;
      },
    });
    const r = materialize({ entries: [{ name: 'A_TOKEN', value: VALUE_A }], path: file, fs: stuck });
    assert.equal(r.applied, true);
    assert.equal(r.staleBackup, 'remove_failed');
    assert.ok(fs.existsSync(`${file}.bak`), 'it really is still there');
  });

  it('the apply audit row says when the stale backup could not be removed (control: it stays quiet otherwise)', async () => {
    const adapter = createMemoryAdapter({ atomic: true });
    const store = createSecretsStore({ adapter, env: { GATETEST_SECRETS_MASTER_KEY: crypto.randomBytes(32).toString('base64') }, exampleFiles: [] });
    await store.set('A_TOKEN', VALUE_A, WHO);
    const dir = makeTempDir('gt-hygiene-');
    const unitEnvFile = path.join(dir, 'platform.env');
    await panel.applyNow({ store, unitEnvFile, ctx: WHO });
    assert.ok(!/stale_bak/.test(adapter.audit.at(-1).detail), 'a normal apply does not mention it');
    fs.writeFileSync(`${unitEnvFile}.bak`, 'x\n');
    const stuck = new Proxy(fs, {
      get(t, k) {
        const f = t[k];
        if (k === 'unlinkSync') return (p, ...a) => { if (String(p).endsWith('.bak')) throw Object.assign(new Error('denied'), { code: 'EPERM' }); return f.call(t, p, ...a); };
        return typeof f === 'function' ? f.bind(t) : f;
      },
    });
    await panel.applyNow({ store, unitEnvFile, ctx: WHO, fs: stuck });
    assert.match(adapter.audit.at(-1).detail, /stale_bak=remove_failed/);
    assert.equal(adapter.audit.at(-1).outcome, 'ok');
  });
});
