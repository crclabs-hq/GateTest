// =============================================================================
// SITE INVENTORY — scripts/ops/generate-site-inventory.js,
// website/app/data/site-inventory.json, website/app/lib/medic/inventory.js
// =============================================================================
// ADR-028 Stage 1a. The medic's map of the site is GENERATED from the tree
// (Doctrine 7) and every entry has an explicit probe class (default-deny).
// Control pairs (Doctrine 3): an unclassified route fails and a classified one
// passes; a state-changing GET marked probe-able fails and the safe read beside
// it passes; a route removed from the tree makes the file stale.
// =============================================================================

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const gen = require('../scripts/ops/generate-site-inventory');
const inv = require('../website/app/lib/medic/inventory');

const ROOT = path.resolve(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const file = JSON.parse(read(gen.OUT));
const built = gen.build();

/** An independent walk of the tree (not the generator's), counting one leaf name. */
function count(dir, leaf) {
  let n = 0;
  for (const d of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (d.name === 'node_modules' || d.name === '.next') continue;
    if (d.isDirectory()) n += count(`${dir}/${d.name}`, leaf);
    else if (d.name === leaf) n += 1;
  }
  return n;
}

describe('the generated inventory matches the tree', () => {
  it('the file on disk is exactly what the generator writes', () => {
    assert.equal(read(gen.OUT), gen.render(built.entries));
  });

  it('every page.tsx and every route.ts is an entry, none invented', () => {
    const pages = file.entries.filter((e) => e.kind === 'page').length;
    const routes = file.entries.filter((e) => e.kind === 'route').length;
    assert.equal(pages, count('website/app', 'page.tsx'));
    assert.equal(routes, count('website/app', 'route.ts'));
    const units = file.entries.filter((e) => e.kind === 'unit' || e.kind === 'timer').length;
    console.log(`inventory: ${pages} of ${pages} pages, ${routes} of ${routes} route files, ${units} units`);
    const by = {};
    for (const e of file.entries) by[`${e.kind}:${e.probe}`] = (by[`${e.kind}:${e.probe}`] || 0) + 1;
    console.log(`inventory classes: ${JSON.stringify(by)}`);
    assert.ok(pages > 0 && routes > 0 && units > 0);
  });

  it('every unit and timer file under the two systemd directories is an entry', () => {
    const names = new Set();
    for (const dir of ['scripts/deploy/systemd', 'infra/systemd']) {
      for (const f of fs.readdirSync(path.join(ROOT, dir))) if (/\.(service|timer|socket)$/.test(f)) names.add(f);
    }
    const listed = new Set(file.entries.filter((e) => e.kind === 'unit' || e.kind === 'timer').map((e) => e.path));
    assert.deepEqual([...listed].sort(), [...names].sort());
    assert.ok(file.entries.filter((e) => e.kind === 'unit' || e.kind === 'timer').every((e) => e.probe === 'unit'));
  });

  it('no entry has a problem: every one is classified and every tripwire is quiet', () => {
    assert.deepEqual(gen.problems(built.entries, built.ov), []);
  });
});

describe('default-deny classification (control pair)', () => {
  const classified = { id: 'route:/api/x', kind: 'route', path: '/api/x', methods: ['GET'], probe: 'read' };
  const noGuard = 'export async function GET() { return Response.json({ ok: true }); }';

  it('control: a route with a class and a quiet source passes', () => {
    assert.deepEqual(inv.entryProblems(classified, noGuard), []);
  });

  it('a route with NO class fails, and so does a planted unclassified route in the real inventory', () => {
    const planted = { id: 'route:/api/planted', kind: 'route', path: '/api/planted', methods: ['GET'] };
    assert.match(inv.entryProblems(planted, noGuard)[0], /no probe class/);
    const problems = inv.inventoryProblems([...file.entries, planted], () => undefined);
    assert.ok(problems.some((p) => p.includes('route:/api/planted')));
  });

  it('a state-changing GET marked probe-able fails: the floor, and the source tripwire', () => {
    for (const p of ['/api/watches/tick', '/api/scan/worker/tick', '/api/auth/callback', '/api/auth/gluecron', '/api/badge', '/api/badge/[repo]', '/api/github/callback', '/badge/[owner]/[repo]']) { // retired-ok: real route path
      const bad = { id: `route:${p}`, kind: 'route', path: p, methods: ['GET'], probe: 'read' };
      assert.ok(inv.entryProblems(bad, noGuard).length > 0, `${p} must never be a real read`);
    }
    const writes = 'export async function GET() { await sql`INSERT INTO hits (n) VALUES (1)`; return Response.json({}); }';
    assert.match(inv.entryProblems(classified, writes)[0], /writes or spends/);
  });

  it('a mount probe on a GET with no refusal guard fails; with the guard it passes', () => {
    const mount = { id: 'route:/api/y', kind: 'route', path: '/api/y', methods: ['GET'], probe: 'mount' };
    assert.match(inv.entryProblems(mount, noGuard)[0], /no refusal guard/);
    assert.deepEqual(inv.entryProblems(mount, 'const r = await requireAdminRouteAsync(req); if (r) return r;'), []);
    assert.deepEqual(inv.entryProblems({ ...mount, methods: ['POST'] }, noGuard), []);
  });

  it('declared needs a reason; an unknown class is refused', () => {
    assert.match(inv.entryProblems({ id: 'route:/z', kind: 'route', path: '/z', methods: [], probe: 'declared' })[0], /no reason/);
    assert.match(inv.entryProblems({ id: 'route:/z', kind: 'route', path: '/z', methods: [], probe: 'maybe' })[0], /unknown probe class/);
  });

  it('in the real inventory, every floor GET is declared or a mount, never a read', () => {
    const floor = file.entries.filter((e) => e.kind === 'route' && inv.isNeverRead(e.path));
    assert.ok(floor.length >= 12, `expected the floor to cover the callbacks, ticks, sign-ins and badges, saw ${floor.length}`);
    for (const e of floor) assert.ok(['declared', 'mount'].includes(e.probe), `${e.id} is ${e.probe}`);
    const ticks = floor.filter((e) => /tick$/.test(e.path));
    assert.deepEqual(ticks.map((e) => e.probe), ['mount', 'mount']);
    assert.ok(ticks.every((e) => e.expect.includes(401)));
  });
});

describe('staleness (control pair)', () => {
  it('a route removed from the tree leaves the committed file stale', () => {
    const fewer = built.entries.filter((e) => e.id !== 'route:/api/health');
    assert.notEqual(gen.render(fewer), read(gen.OUT));
    assert.equal(gen.render(built.entries), read(gen.OUT));
  });

  it('an override naming a path that no longer exists fails; the real overrides do not', () => {
    const ov = JSON.parse(JSON.stringify(built.ov));
    ov.routes['/api/removed-long-ago'] = { probe: 'read', expect: [200] };
    assert.match(gen.staleOverrides(built.entries, ov)[0], /removed-long-ago/);
    assert.deepEqual(gen.staleOverrides(built.entries, built.ov), []);
  });

  it('every page sample names a slug that really is in the catalogue it cites', () => {
    for (const [route, s] of Object.entries(built.ov.pages.samples)) {
      const slug = s.path.split('/').pop();
      assert.ok(read(s.source).includes(slug), `${route}: ${slug} is not in ${s.source}`);
    }
  });
});

describe('coverage folds stored verdicts into three states', () => {
  const small = { entries: [
    { id: 'page:/a', kind: 'page', probe: 'page' },
    { id: 'page:/b', kind: 'page', probe: 'page' },
    { id: 'page:/c', kind: 'page', probe: 'declared', reason: 'no sample' },
    { id: 'unit:u.service', kind: 'unit', probe: 'unit' },
  ] };
  const now = new Date('2026-11-21T12:00:00Z');
  const rows = [
    { caseId: 'site:page:/a', status: 'pass', checkedAt: now },
    { caseId: 'site:page:/b', status: 'fail', checkedAt: now, reason: 'HTTP 500' },
  ];

  it('counts ok, failing and not checked, with the reasons', () => {
    const c = inv.coverage(small, rows, now);
    assert.deepEqual(c.kinds.page, { total: 3, ok: 1, failing: 1, notChecked: 1 });
    assert.deepEqual(c.kinds.unit, { total: 1, ok: 0, failing: 0, notChecked: 1 });
    assert.equal(c.notChecked['declared: no sample'], 1);
    assert.equal(c.notChecked['no box reader'], 1);
  });

  it('control: a verdict older than 90 minutes is not checked, not a stale green', () => {
    const old = rows.map((r) => ({ ...r, checkedAt: new Date(now.getTime() - 2 * 3600_000) }));
    const c = inv.coverage(small, old, now);
    assert.equal(c.kinds.page.ok, 0);
    assert.equal(c.kinds.page.notChecked, 3);
  });
});
