'use strict';

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');

const lib = require('../scripts/ops/vultr-ephemeral-runner-lib');
const { runCli } = require('../scripts/ops/vultr-ephemeral-runner');

const SNAP_ID = '11111111-2222-3333-4444-555555555555';

describe('vultr-ephemeral-runner pure invariants (control pairs)', () => {
  it('accepts approved >=4 GB plans and refuses <4 GB OOM plans', () => {
    const ok = lib.validatePlan('vhp-4c-8gb-amd');
    assert.equal(ok.ramGb, 8);
    assert.equal(ok.hourlyUsd, 0.071);

    assert.throws(() => lib.validatePlan('vc2-1c-1gb'), /min 4 GB RAM/i);
    assert.throws(() => lib.validatePlan('vc2-1c-2gb'), /min 4 GB RAM/i);
    assert.throws(() => lib.validatePlan('unknown-plan'), /min 4 GB RAM/i);
  });

  it('builds create payload with backups disabled, required tag, and secret-free cloud-init', () => {
    const { payload, planSpec } = lib.buildCreateInstancePayload({
      snapshotId: SNAP_ID,
      plan: 'vhp-4c-8gb-amd',
      region: 'syd',
      label: 'gatetest-ci-eph-test1',
      idleMin: 15,
      maxAgeMin: 90,
    });
    assert.equal(planSpec.hourlyUsd, 0.071);
    assert.equal(payload.backups, 'disabled');
    assert.equal(payload.enable_ipv6, false);
    assert.equal(payload.snapshot_id, SNAP_ID);
    assert.ok(payload.tags.includes(lib.REQUIRED_TAG));
    assert.ok(payload.tags.includes('idle-min:15'));
    assert.ok(payload.tags.includes('max-age-min:90'));

    const decoded = Buffer.from(payload.user_data, 'base64').toString('utf8');
    assert.match(decoded, /rm -f \/var\/lib\/gatetest-ci\/state\/registration\.json/);
    assert.match(decoded, /EPHEMERAL_IDLE_MIN=15/);
    assert.match(decoded, /EPHEMERAL_MAX_AGE_MIN=90/);
    assert.doesNotMatch(decoded, /API_KEY|TOKEN|SECRET/i);
  });

  it('assertDestroyAllowed passes for tagged ephemeral VM and refuses untagged production box', () => {
    const ephemeral = { id: 'aaaaaaaa-1111-2222-3333-444444444444', label: 'gatetest-ci-eph-1', tags: [lib.REQUIRED_TAG] };
    const prod = { id: 'bbbbbbbb-1111-2222-3333-444444444444', label: 'gatetest-1', tags: ['production'] };

    assert.equal(lib.assertDestroyAllowed(ephemeral), true);
    assert.throws(() => lib.assertDestroyAllowed(prod), /lacks required tag "gatetest-ephemeral-ci"/);
    assert.throws(() => lib.assertDestroyAllowed({ id: 'cccccccc-1111-2222-3333-444444444444', tags: [] }), /lacks required tag/);
  });

  it('selectReapTargets picks only expired tagged instances and spares fresh or untagged ones', () => {
    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    const instances = [
      { id: 'old-tagged', label: 'eph-old', tags: [lib.REQUIRED_TAG, 'max-age-min:120'], date_created: '2026-12-15T07:30:00Z' },
      { id: 'tag-cap-expired', label: 'eph-short', tags: [lib.REQUIRED_TAG, 'max-age-min:45'], date_created: '2026-12-15T09:00:00Z' },
      { id: 'fresh-tagged', label: 'eph-fresh', tags: [lib.REQUIRED_TAG, 'max-age-min:120'], date_created: '2026-12-15T09:40:00Z' },
      { id: 'old-prod', label: 'gatetest-1', tags: ['production'], date_created: '2026-01-01T00:00:00Z' },
    ];
    const targets = lib.selectReapTargets(instances, { nowMs, maxAgeMin: 120 });
    assert.deepEqual(targets.map((t) => t.instance.id), ['old-tagged', 'tag-cap-expired']);
  });

  it('estimateCostUsd rounds up to billed Vultr hours', () => {
    assert.equal(lib.estimateCostUsd('vhp-4c-8gb-amd', 10 * 60000), 0.071);
    assert.equal(lib.estimateCostUsd('vhp-4c-8gb-amd', 95 * 60000), 0.142);
    assert.equal(lib.estimateCostUsd('unknown', 60000), null);
  });
});

describe('vultr-ephemeral-runner CLI end-to-end against real loopback HTTP server', () => {
  let server;
  let baseUrl;
  const requests = [];
  const store = new Map();

  before(async () => {
    server = http.createServer((req, res) => {
      const chunks = [];
      req.on('data', (c) => chunks.push(c));
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8');
        requests.push({ method: req.method, url: req.url, auth: req.headers.authorization, body: rawBody ? JSON.parse(rawBody) : null });

        if (req.headers.authorization !== 'Bearer test-subaccount-key') {
          res.writeHead(401, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ error: 'Invalid API token' }));
        }

        if (req.method === 'POST' && req.url === '/v2/instances') {
          const body = JSON.parse(rawBody);
          const inst = {
            id: 'eeeeeeee-1111-2222-3333-444444444444',
            label: body.label,
            plan: body.plan,
            region: body.region,
            tags: body.tags,
            status: 'pending',
            main_ip: '203.0.113.10',
            date_created: '2026-12-15T09:50:00Z',
          };
          store.set(inst.id, inst);
          res.writeHead(202, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ instance: inst }));
        }

        if (req.method === 'GET' && req.url.startsWith('/v2/instances?')) {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          return res.end(JSON.stringify({ instances: [...store.values()] }));
        }

        const single = req.url.match(/^\/v2\/instances\/([^/?]+)$/);
        if (single) {
          const id = decodeURIComponent(single[1]);
          const inst = store.get(id);
          if (!inst) {
            res.writeHead(404, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ error: 'Not found' }));
          }
          if (req.method === 'GET') {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            return res.end(JSON.stringify({ instance: inst }));
          }
          if (req.method === 'DELETE') {
            store.delete(id);
            res.writeHead(204);
            return res.end();
          }
        }

        res.writeHead(404);
        return res.end();
      });
    });

    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const addr = server.address();
    baseUrl = `http://127.0.0.1:${addr.port}/v2`;
  });

  after(async () => {
    await new Promise((resolve) => server.close(resolve));
  });

  it('returns NOT CHECKED (exit 2) when GATETEST_VULTR_API_KEY is unset, and dry-run makes 0 HTTP calls', async () => {
    const beforeCount = requests.length;
    const nc = await runCli(['status'], {});
    assert.equal(nc.exitCode, 2);
    assert.equal(nc.result.status, 'NOT CHECKED');

    const dry = await runCli(['up', '--snapshot', SNAP_ID, '--dry-run'], {});
    assert.equal(dry.exitCode, 0);
    assert.equal(dry.result.status, 'DRY_RUN');
    assert.equal(dry.result.payload.backups, 'disabled');
    assert.equal(requests.length, beforeCount);
  });

  it('runs up -> status -> refuses destroying gatetest-1 -> reap expired -> down DELETE cleanly', async () => {
    const env = {
      GATETEST_VULTR_API_KEY: 'test-subaccount-key',
      GATETEST_VULTR_API_BASE: baseUrl,
      GATETEST_VULTR_SNAPSHOT_ID: SNAP_ID,
    };

    // Plant untagged production server + one expired ephemeral server in the store
    store.set('prod1111-1111-2222-3333-444444444444', {
      id: 'prod1111-1111-2222-3333-444444444444',
      label: 'gatetest-1',
      plan: 'vhp-4c-8gb-amd',
      region: 'syd',
      tags: ['production'],
      status: 'active',
      date_created: '2026-01-01T00:00:00Z',
    });
    store.set('old11111-1111-2222-3333-444444444444', {
      id: 'old11111-1111-2222-3333-444444444444',
      label: 'gatetest-ci-eph-old',
      plan: 'vhp-2c-4gb-amd',
      region: 'syd',
      tags: [lib.REQUIRED_TAG, 'max-age-min:60'],
      status: 'active',
      date_created: '2026-12-15T08:00:00Z',
    });

    const created = await runCli(['up', '--label', 'gatetest-ci-eph-live'], env);
    assert.equal(created.exitCode, 0);
    assert.equal(created.result.status, 'CREATED');
    assert.equal(created.result.backups, 'disabled');

    const nowMs = Date.parse('2026-12-15T10:00:00Z');
    const st = await runCli(['status'], env, { nowMs });
    assert.equal(st.exitCode, 0);
    assert.equal(st.result.count, 2); // prod box is excluded by tag filter

    // Fail-closed refusal when targeting untagged production instance
    await assert.rejects(
      () => runCli(['down', '--id', 'prod1111-1111-2222-3333-444444444444'], env),
      /lacks required tag "gatetest-ephemeral-ci"/
    );
    assert.ok(store.has('prod1111-1111-2222-3333-444444444444'));

    // Reap destroys ONLY the expired ephemeral runner via HTTP DELETE
    const reaped = await runCli(['reap', '--max-age-min', '120'], env, { nowMs });
    assert.equal(reaped.exitCode, 0);
    assert.equal(reaped.result.count, 1);
    assert.equal(reaped.result.destroyed[0].id, 'old11111-1111-2222-3333-444444444444');
    assert.ok(!store.has('old11111-1111-2222-3333-444444444444'));
    assert.ok(store.has('eeeeeeee-1111-2222-3333-444444444444'));

    // Down --all destroys the remaining ephemeral runner and leaves production intact
    const down = await runCli(['down', '--all'], env);
    assert.equal(down.exitCode, 0);
    assert.equal(down.result.count, 1);
    assert.ok(!store.has('eeeeeeee-1111-2222-3333-444444444444'));
    assert.ok(store.has('prod1111-1111-2222-3333-444444444444'));

    const deleteCalls = requests.filter((r) => r.method === 'DELETE');
    assert.equal(deleteCalls.length, 2);
    assert.equal(requests.some((r) => r.url.includes('/halt')), false);
  });
});
