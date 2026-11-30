'use strict';
/**
 * Licensed modules (ADR-011): the registry, the resolver's precedence and the
 * runner hook, each with the control that proves the gate is not always shut.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');

const lm = require('../src/core/licensed-modules');
const { FIRST_PARTY_OWNER } = require('../src/core/admin-override');
const { GateTest } = require('../src/index');
const { GateTestConfig } = require('../src/core/config');

const yes = (entitlements) => async () => ({ status: 200, json: async () => ({ entitlements }) });
const status = (code) => async () => ({ status: code, json: async () => ({}) });
const configWithOwner = (owner) => ({ get: (k) => (k === 'owner' ? owner : undefined) });

describe('registry', () => {
  it('noSlop is licensed under no-slop; an ordinary module is not', () => {
    assert.strictEqual(lm.entitlementFor('noSlop'), 'no-slop');
    assert.strictEqual(lm.isLicensed('noSlop'), true);
    assert.strictEqual(lm.isLicensed('secrets'), false);
    assert.strictEqual(lm.entitlementFor('secrets'), null);
    assert.strictEqual(lm.isLicensed('toString'), false, 'prototype names are not modules');
    assert.ok(Object.isFrozen(lm.LICENSED_MODULES));
  });

  it('noSlop left the standard suite and stays in full, nuclear and no-slop', () => {
    const cfg = new GateTestConfig(process.cwd());
    assert.ok(!cfg.getSuite('standard').includes('noSlop'));
    for (const s of ['full', 'nuclear', 'no-slop']) assert.ok(cfg.getSuite(s).includes('noSlop'), s);
    assert.strictEqual(cfg.getSuite('standard').length, 49);
  });
});

describe('resolveEntitlements', () => {
  it('hosted tier grant wins and makes no network call', async () => {
    const r = await lm.resolveEntitlements({ hosted: { hosted: true, licensedModules: ['noSlop'] }, env: { GATETEST_API_KEY: 'k' }, fetch: () => { throw new Error('no network'); } });
    assert.strictEqual(r.source, 'hosted');
    assert.ok(r.entitlements.has('no-slop'));
    assert.strictEqual(r.notChecked, null);
  });

  it('control: a hosted tier with an empty grant has none, even with owner config and a key', async () => {
    const r = await lm.resolveEntitlements({ hosted: { hosted: true, licensedModules: [] }, config: configWithOwner(FIRST_PARTY_OWNER), env: { GATETEST_API_KEY: 'k' }, fetch: yes(['no-slop']) });
    assert.strictEqual(r.entitlements.size, 0);
    assert.match(r.notChecked, /needs a GateTest key/);
  });

  it('a hosted run with no grant at all never takes the owner key or the environment key', async () => {
    const r = await lm.resolveEntitlements({ hosted: { hosted: true }, config: configWithOwner(FIRST_PARTY_OWNER), env: { GATETEST_API_KEY: 'k' }, fetch: yes(['no-slop']) });
    assert.strictEqual(r.entitlements.size, 0);
    assert.strictEqual(r.source, 'none');
  });

  it('a config owner marker grants nothing (Phase 1); only the in-process first-party grant does', async (t) => {
    const own = await lm.resolveEntitlements({ config: configWithOwner(FIRST_PARTY_OWNER), env: {} });
    assert.strictEqual(own.source, 'none');
    assert.strictEqual(own.entitlements.size, 0);
    lm.grantFirstParty();
    t.after(() => lm._revokeFirstParty());
    const granted = await lm.resolveEntitlements({ config: configWithOwner('someone-else'), env: {} });
    assert.strictEqual(granted.source, 'first-party');
    assert.ok(granted.entitlements.has('no-slop'));
  });

  it('any other owner gets none', async () => {
    const other = await lm.resolveEntitlements({ config: configWithOwner('someone-else'), env: {} });
    assert.strictEqual(other.source, 'none');
    assert.strictEqual(other.entitlements.size, 0);
  });

  it('a key the verifier accepts grants its entitlements; one it rejects says key rejected', async () => {
    const ok = await lm.resolveEntitlements({ env: { GATETEST_API_KEY: 'gtmcp_x' }, fetch: yes(['no-slop']) });
    assert.strictEqual(ok.source, 'key');
    assert.ok(ok.entitlements.has('no-slop'));
    const no = await lm.resolveEntitlements({ env: { GATETEST_API_KEY: 'gtmcp_x' }, fetch: status(401) });
    assert.strictEqual(no.entitlements.size, 0);
    assert.match(no.notChecked, /key rejected/);
  });

  it('a key whose entitlements do not include no-slop does not unlock it', async () => {
    const r = await lm.resolveEntitlements({ env: { GATETEST_API_KEY: 'gtmcp_x' }, fetch: yes(['something-else']) });
    assert.ok(!r.entitlements.has('no-slop'));
  });

  it('an unreachable verifier is not checked, never a grant', async () => {
    const r = await lm.resolveEntitlements({ env: { GATETEST_API_KEY: 'gtmcp_x' }, fetch: async () => { throw new Error('down'); } });
    assert.strictEqual(r.entitlements.size, 0);
    assert.match(r.notChecked, /could not be reached/);
  });

  it('GATETEST_ADMIN=1 does not grant an entitlement (it only softens the gate)', async () => {
    const r = await lm.resolveEntitlements({ env: { GATETEST_ADMIN: '1' }, config: configWithOwner(undefined) });
    assert.strictEqual(r.entitlements.size, 0);
    assert.match(r.notChecked, /needs a GateTest key/);
  });

  it('the key is read from the environment only, never from config', async () => {
    const cfg = { get: (k) => (k === 'apiKey' || k === 'GATETEST_API_KEY' ? 'gtmcp_x' : undefined) };
    const r = await lm.resolveEntitlements({ env: {}, config: cfg, fetch: yes(['no-slop']) });
    assert.strictEqual(r.entitlements.size, 0);
  });
});

describe('the runner hook', () => {
  function project({ owner } = {}) {
    const root = makeTempDir('gt-licensed-');
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src', 'A.tsx'), 'export const A = () => <div className="text-[10px]">x</div>;\n');
    fs.writeFileSync(path.join(root, 'package.json'), '{"name":"p","version":"1.0.0","devDependencies":{"tailwindcss":"3.0.0"}}');
    if (owner) fs.writeFileSync(path.join(root, '.gatetest.json'), JSON.stringify({ owner }));
    return root;
  }
  const entry = (summary) => summary.results.find((r) => r.module === 'noSlop');
  const prevKey = process.env.GATETEST_API_KEY;
  const prevAdmin = process.env.GATETEST_ADMIN;

  it('without owner or key: skipped, not checked, with the message; the explicit request reads NOT_CHECKED (#19550)', async () => {
    delete process.env.GATETEST_API_KEY; delete process.env.GATETEST_ADMIN;
    try {
      const s = await new GateTest(project(), {}).init().runModule('noSlop');
      const e = entry(s);
      assert.strictEqual(e.status, 'skipped');
      assert.match(e.error, /^NOT CHECKED: No-Slop Gate needs a GateTest key/);
      assert.strictEqual(s.gateStatus, 'NOT_CHECKED');
    } finally { if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey; if (prevAdmin !== undefined) process.env.GATETEST_ADMIN = prevAdmin; }
  });

  it('control: with the first-party grant the same project is scanned and finds the slop; the owner marker alone is not enough', async (t) => {
    delete process.env.GATETEST_API_KEY;
    try {
      const marker = await new GateTest(project({ owner: FIRST_PARTY_OWNER }), {}).init().runModule('noSlop');
      assert.strictEqual(entry(marker).status, 'skipped');
      lm.grantFirstParty();
      t.after(() => lm._revokeFirstParty());
      const s = await new GateTest(project({ owner: FIRST_PARTY_OWNER }), {}).init().runModule('noSlop');
      const e = entry(s);
      assert.notStrictEqual(e.status, 'skipped');
      assert.strictEqual(e.licensedVia, 'first-party');
      assert.ok(e.warnings > 0, 'the module really ran: it found the arbitrary value');
    } finally { if (prevKey !== undefined) process.env.GATETEST_API_KEY = prevKey; }
  });

  it('a verified key runs it once per run; a rejected key does not', async () => {
    const prev = process.env.GATETEST_API_KEY;
    process.env.GATETEST_API_KEY = 'gtmcp_x';
    try {
      let calls = 0;
      const okFetch = async () => { calls++; return { status: 200, json: async () => ({ entitlements: ['no-slop'] }) }; };
      const ran = entry(await new GateTest(project(), { licenseFetch: okFetch }).init().runModule('noSlop'));
      assert.strictEqual(ran.licensedVia, 'key');
      assert.strictEqual(calls, 1);
      const refused = entry(await new GateTest(project(), { licenseFetch: status(401) }).init().runModule('noSlop'));
      assert.strictEqual(refused.status, 'skipped');
      assert.match(refused.error, /key rejected/);
    } finally { if (prev === undefined) delete process.env.GATETEST_API_KEY; else process.env.GATETEST_API_KEY = prev; }
  });

  it('GATETEST_ADMIN=1 does not unlock the module', async () => {
    const prevA = process.env.GATETEST_ADMIN; const prevK = process.env.GATETEST_API_KEY;
    process.env.GATETEST_ADMIN = '1'; delete process.env.GATETEST_API_KEY;
    try {
      assert.strictEqual(entry(await new GateTest(project(), {}).init().runModule('noSlop')).status, 'skipped');
    } finally {
      if (prevA === undefined) delete process.env.GATETEST_ADMIN; else process.env.GATETEST_ADMIN = prevA;
      if (prevK !== undefined) process.env.GATETEST_API_KEY = prevK;
    }
  });

  it('a hosted run takes the dispatcher grant: [] holds it back, ["noSlop"] runs it, owner config is ignored', async () => {
    const root = project({ owner: FIRST_PARTY_OWNER });
    const none = entry(await new GateTest(root, { hosted: true, licensedModules: [] }).init().runModule('noSlop'));
    assert.strictEqual(none.status, 'skipped');
    const granted = entry(await new GateTest(root, { hosted: true, licensedModules: ['noSlop'] }).init().runModule('noSlop'));
    assert.strictEqual(granted.licensedVia, 'hosted');
    assert.notStrictEqual(granted.status, 'skipped');
  });
});
