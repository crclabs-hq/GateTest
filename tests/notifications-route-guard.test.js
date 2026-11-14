'use strict';

// S02 gate fix (PR 8468): the notifications route's session guard is a local
// helper. authBypass reads the handler text, so the helper must carry a guard
// name (requireX) or the GET handler is reported "unprotected". Control pair:
// the real route is clean; the same route with the guard call renamed to a
// non-guard name still fires, so the probe is proven able to see the finding.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');

const AuthBypass = require('../src/modules/auth-bypass');

const ROUTE = path.join(__dirname, '..', 'website', 'app', 'api', 'account', 'notifications', 'route.ts');

async function blocking(content) {
  const root = makeTempDir('gt-notif-route-');
  try {
    const rel = 'website/app/api/account/notifications/route.ts';
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && (c.meta.severity || 'error') === 'error');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('notifications route session guard', () => {
  const src = fs.readFileSync(ROUTE, 'utf8');
  it('the real route reports no unprotected handler', async () => {
    assert.deepEqual(await blocking(src), []);
  });
  it('the real route still refuses unverified (403) and signed-out (401) sessions', () => {
    assert.match(src, /state === "unverified"\) return \{ refusal: emailNotVerified\(\) \}/);
    assert.match(src, /status: 401/);
  });
  it('control: the same route with the guard call renamed to a non-guard name is still flagged', async () => {
    const renamed = src.replace(/requireSessionEmail/g, 'sessionEmail');
    assert.notEqual(renamed, src);
    const found = await blocking(renamed);
    assert.ok(found.length >= 1, 'the probe must be able to see the unprotected GET');
  });
});
