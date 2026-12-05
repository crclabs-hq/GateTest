'use strict';
/**
 * GT-S.10: Guarded npm registry existence, age (<30d), and recent maintainer-change
 * checks for `aiHallucination`, with strict three-state honesty (offline / failure -> NOT CHECKED).
 */
const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');

const AiHallucination = require('../src/modules/ai-hallucination');
const { registryUrlFor, queryRegistryPackage } = require('../src/core/ai-hallucination-registry');

const NOW_MS = Date.parse('2026-12-04T00:00:00.000Z');
const PUBLIC_DNS = { lookup: async () => [{ address: '104.16.25.34', family: 4 }] };

const jsonResp = (status, body, headers = {}) => ({
  status, headers: { get: (k) => headers[k.toLowerCase()] || null }, json: async () => body, body: null,
});

function makePackument({ created, versions, latest, maintainers }) {
  const time = { created, modified: versions[latest].published };
  const verMap = {};
  for (const [v, info] of Object.entries(versions)) {
    time[v] = info.published;
    verMap[v] = { version: v, ...(info.user ? { _npmUser: { name: info.user } } : {}),
      ...(info.maintainers ? { maintainers: info.maintainers.map((name) => ({ name })) } : {}) };
  }
  return { 'dist-tags': { latest }, time, versions: verMap, ...(maintainers ? { maintainers: maintainers.map((name) => ({ name })) } : {}) };
}

function makeFixture(deps, code) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-s10-reg-'));
  fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name: 'fixture-app', dependencies: deps }));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src/index.js'), code);
  return root;
}

async function runModule(root, configExtra = {}) {
  const checks = [];
  const result = { checks, addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } };
  await new AiHallucination().run(result, {
    projectRoot: root, registryNowMs: NOW_MS, registryDnsAdapter: PUBLIC_DNS, ...configExtra,
  });
  return checks;
}

describe('GT-S.10 — aiHallucination guarded npm registry checks', () => {
  const dirs = [];
  const track = (d) => { dirs.push(d); return d; };
  after(() => { for (const d of dirs) fs.rmSync(d, { recursive: true, force: true }); });

  it('control pair: slopsquat 404, <30d package, and recent maintainer takeover fire; established package stays quiet', async () => {
    const root = track(makeFixture(
      { 'established-lib': '^4.0.0', 'brand-new-squat': '^1.0.0', 'hijacked-util': '^2.0.1', 'slopsquat-404-pkg': '^1.0.0' },
      "require('established-lib'); require('brand-new-squat'); require('hijacked-util'); require('slopsquat-404-pkg');\n",
    ));
    const registry = {
      'established-lib': jsonResp(200, makePackument({
        created: '2018-03-01T00:00:00.000Z', latest: '4.2.0', maintainers: ['alice', 'bob'],
        versions: {
          '1.0.0': { published: '2018-03-01T00:00:00.000Z', user: 'alice', maintainers: ['alice'] },
          '4.2.0': { published: '2026-11-28T00:00:00.000Z', user: 'alice', maintainers: ['alice', 'bob'] },
        },
      })),
      'brand-new-squat': jsonResp(200, makePackument({
        created: '2026-11-29T00:00:00.000Z', latest: '1.0.0',
        versions: { '1.0.0': { published: '2026-11-29T00:00:00.000Z', user: 'squatter' } },
      })),
      'hijacked-util': jsonResp(200, makePackument({
        created: '2020-01-10T00:00:00.000Z', latest: '2.0.1', maintainers: ['eve'],
        versions: {
          '1.0.0': { published: '2020-01-10T00:00:00.000Z', user: 'alice', maintainers: ['alice'] },
          '2.0.0': { published: '2025-06-01T00:00:00.000Z', user: 'alice', maintainers: ['alice'] },
          '2.0.1': { published: '2026-12-01T00:00:00.000Z', user: 'eve', maintainers: ['eve'] },
        },
      })),
      'slopsquat-404-pkg': jsonResp(404, { error: 'Not found' }),
    };
    const requested = [];
    const checks = await runModule(root, {
      checkRegistry: true,
      registryFetch: async (url) => { requested.push(url); return registry[url.split('/').pop()]; },
    });

    const failed = checks.filter((c) => !c.passed);
    assert.ok(failed.some((c) => c.name === 'ai-hallucination:registry-missing:slopsquat-404-pkg' && c.severity === 'warning'));
    assert.ok(failed.some((c) => c.name === 'ai-hallucination:registry-new-package:brand-new-squat' && c.severity === 'warning'));
    assert.ok(failed.some((c) => c.name === 'ai-hallucination:registry-recent-maintainer:hijacked-util' && c.severity === 'warning'));
    assert.ok(!failed.some((c) => c.name.includes('established-lib')), 'established stable package must stay quiet');
    assert.equal(checks.filter((c) => !c.passed && c.severity === 'error').length, 0, 'unproven rules must not emit blocking errors');
    assert.equal(requested.length, 4);
    const summary = checks.find((c) => c.name === 'ai-hallucination:registry-check');
    assert.equal(summary.evidence, true);
    assert.equal(summary.checkedPackages, 4);
  });

  it('negative control: old maintainer change (>30 days ago) stays quiet', async () => {
    const root = track(makeFixture({ 'handed-off-old': '^2.0.0' }, "require('handed-off-old');\n"));
    const checks = await runModule(root, {
      checkRegistry: true,
      registryFetch: async () => jsonResp(200, makePackument({
        created: '2019-01-01T00:00:00.000Z', latest: '2.0.0',
        versions: {
          '1.0.0': { published: '2019-01-01T00:00:00.000Z', user: 'alice' },
          '2.0.0': { published: '2026-06-01T00:00:00.000Z', user: 'bob' },
        },
      })),
    });
    assert.equal(checks.filter((c) => !c.passed).length, 0);
  });

  it('offline (GATETEST_OFFLINE=1, offline:true, airgap:true) and default-disabled report NOT CHECKED with 0 requests', async () => {
    const root = track(makeFixture({ express: '^4.0.0' }, "require('express');\n"));
    let calls = 0;
    const spyFetch = async () => { calls++; return jsonResp(200, {}); };

    for (const cfg of [{ offline: true, registryFetch: spyFetch }, { airgap: true, registryFetch: spyFetch }, {}]) {
      const checks = await runModule(root, cfg);
      const nc = checks.find((c) => c.name === 'ai-hallucination:registry-check');
      assert.ok(nc && nc.notChecked === true && nc.partial === true && nc.reason.length > 0, `expected NOT CHECKED: ${JSON.stringify(nc)}`);
    }
    const prevOffline = process.env.GATETEST_OFFLINE;
    process.env.GATETEST_OFFLINE = '1';
    try {
      const checks = await runModule(root, { checkRegistry: true, registryFetch: spyFetch });
      const nc = checks.find((c) => c.name === 'ai-hallucination:registry-check');
      assert.ok(nc && nc.notChecked === true && /offline/i.test(nc.reason));
    } finally {
      if (prevOffline === undefined) delete process.env.GATETEST_OFFLINE; else process.env.GATETEST_OFFLINE = prevOffline;
    }
    assert.equal(calls, 0, 'offline / disabled modes must send zero network requests');
  });

  it('HTTP 503 and network errors report NOT CHECKED (never silent pass)', async () => {
    const root = track(makeFixture({ 'flaky-503': '^1.0.0', 'offline-err': '^1.0.0' }, "require('flaky-503'); require('offline-err');\n"));
    const checks = await runModule(root, {
      checkRegistry: true,
      registryFetch: async (url) => {
        if (url.endsWith('/flaky-503')) return jsonResp(503, {});
        throw new Error('ECONNRESET');
      },
    });
    const nc = checks.find((c) => c.name === 'ai-hallucination:registry-check');
    assert.ok(nc && nc.notChecked === true && nc.partial === true);
    assert.equal(nc.notCheckedPackages.length, 2);
    assert.ok(nc.notCheckedPackages.some((x) => x.pkg === 'flaky-503' && /503/.test(x.reason)));
    assert.ok(nc.notCheckedPackages.some((x) => x.pkg === 'offline-err' && /ECONNRESET/.test(x.reason)));
  });

  it('routes through guardedFetch: redirects to private/metadata IPs are refused fail-closed', async () => {
    const hops = [];
    const res = await queryRegistryPackage('@scope/pkg', {
      nowMs: NOW_MS, dnsAdapter: PUBLIC_DNS,
      fetchImpl: async (url) => { hops.push(url); return jsonResp(302, {}, { location: 'http://169.254.169.254/latest/meta-data/' }); },
    });
    assert.equal(registryUrlFor('@scope/pkg'), 'https://registry.npmjs.org/@scope%2Fpkg');
    assert.equal(hops.length, 1, 'redirect target on metadata IP must never be fetched');
    assert.equal(res.status, 'not_checked');
    assert.equal(res.blocked, true);
    assert.match(res.reason, /guarded fetch refused/i);
  });
});
