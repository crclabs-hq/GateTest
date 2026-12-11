'use strict';

// S02 gate fix (PR 8468): the notifications route's session guard is a local
// helper. authBypass recognises a local guard by SHAPE, not by name: the helper
// calls the session primitive, returns a 401/403 refusal, and the handler
// early-returns that refusal. Renaming the helper keeps the shape, so a rename
// no longer describes an unprotected route. A requireX-named call still counts
// by name, so the controls rename the helper to a non-guard name AND break the
// shape. Control pair: the real route is
// clean; two mutations that break the shape (the handler ignores the refusal;
// the helper never refuses) still fire, so the probe is proven able to see a
// real unprotected GET.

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
  it('control: a GET handler that ignores the helper refusal is still flagged', async () => {
    const mutated = src.replace(/requireSessionEmail/g, 'loadSessionEmail').replace('  if ("refusal" in who) return who.refusal;\n  const email = who.email;', '  const email = (who as { email: string }).email;');
    assert.notEqual(mutated, src);
    const found = await blocking(mutated);
    assert.ok(found.length >= 1, 'the probe must be able to see the unprotected GET');
  });
  it('control: a helper that never returns a refusal is still flagged', async () => {
    const mutated = src
      .replace(/requireSessionEmail/g, 'loadSessionEmail')
      .replace(/return \{ refusal: emailNotVerified\(\) \};/, 'return { email: "" };')
      .replace(/return \{ refusal: NextResponse\.json\([^\n]*\) \};/, 'return { email: "" };');
    assert.notEqual(mutated, src);
    const found = await blocking(mutated);
    assert.ok(found.length >= 1, 'the probe must be able to see the unprotected GET');
  });
});
