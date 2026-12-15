'use strict';

// Route-level behaviour of the auth-bypass module.
// NOT covered here: the local-guard "refusal keys" rule. That code was not in
// the source excerpt these tests were written from. These tests have not been run.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypassModule = require('../src/modules/auth-bypass');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authz-'));
  try {
    const all = {
      'package.json': JSON.stringify({ name: 'fixture', dependencies: { express: '^4.0.0' } }),
      ...files,
    };
    for (const [rel, content] of Object.entries(all)) {
      const abs = path.join(root, rel);
      fs.mkdirSync(path.dirname(abs), { recursive: true });
      fs.writeFileSync(abs, content);
    }
    const checks = [];
    const result = {
      checks,
      addCheck(name, passed, details = {}) {
        checks.push({ name, passed, ...details });
      },
    };
    await new AuthBypassModule().run(result, { projectRoot: root });
    return checks.filter((c) => c.passed === false);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

function flagged(failures, fileName) {
  return failures.some((c) => JSON.stringify(c).includes(fileName));
}

function expressApp(registration) {
  return [
    "const express = require('express');",
    'const app = express();',
    registration,
    'module.exports = app;',
    '',
  ].join('\n');
}

const OPEN_ROUTE = expressApp(
  "app.delete('/api/admin/users/:id', async (req, res) => { await db.users.remove(req.params.id); res.json({ ok: true }); });"
);

describe('auth-bypass: Express registrations', () => {
  it('flags an unauthenticated mutating admin route', async () => {
    const failures = await scan({ 'src/open-routes.js': OPEN_ROUTE });
    assert.equal(flagged(failures, 'open-routes.js'), true);
  });

  it('accepts the same route behind requireAuth', async () => {
    const failures = await scan({
      'src/open-routes.js': OPEN_ROUTE,
      'src/guarded-routes.js': expressApp(
        "app.delete('/api/admin/users/:id', requireAuth, async (req, res) => { await db.users.remove(req.params.id); res.json({ ok: true }); });"
      ),
    });
    assert.equal(flagged(failures, 'open-routes.js'), true);
    assert.equal(flagged(failures, 'guarded-routes.js'), false);
  });

  it('does not scan a test tree as application code', async () => {
    const failures = await scan({
      'src/open-routes.js': OPEN_ROUTE,
      'tests/fixture-routes.js': OPEN_ROUTE,
    });
    assert.equal(flagged(failures, 'open-routes.js'), true);
    assert.equal(flagged(failures, 'fixture-routes.js'), false);
  });
});

describe('auth-bypass: Next.js App Router handlers', () => {
  const open = [
    'export async function POST(req) {',
    '  const body = await req.json();',
    '  await db.users.create(body);',
    '  return Response.json({ ok: true });',
    '}',
    '',
  ].join('\n');

  it('follows request-forwarding delegation to a same-file auth check', async () => {
    const failures = await scan({
      'app/api/admin/open/route.js': open,
      'app/api/admin/wrapped/route.js': [
        'async function handle(req) {',
        '  const session = await getServerSession();',
        "  if (!session) return Response.json({ error: 'unauthorized' }, { status: 401 });",
        '  return Response.json({ ok: true });',
        '}',
        'export async function POST(req) {',
        '  return handle(req);',
        '}',
        '',
      ].join('\n'),
    });
    assert.equal(flagged(failures, 'admin/open/route.js'), true);
    assert.equal(flagged(failures, 'admin/wrapped/route.js'), false);
  });

  it('does not flag a handler that only returns 405', async () => {
    const failures = await scan({
      'app/api/admin/open/route.js': open,
      'app/api/admin/stub/route.js': [
        'export async function DELETE() {',
        "  return Response.json({ error: 'method not allowed' }, { status: 405 });",
        '}',
        '',
      ].join('\n'),
    });
    assert.equal(flagged(failures, 'admin/open/route.js'), true);
    assert.equal(flagged(failures, 'admin/stub/route.js'), false);
  });
});
