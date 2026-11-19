// crossFileTaint control pairs (2026-11-19). sazvy.com apps/api/src/routes/auth.ts:538
// (PR 7802, head 3ddcb310) blocked on
//   if (!rate.allowed) return c.redirect(`${WEB_URL}/login?error=signup_rate_limited`);
// `rate` is built from request input (auth.ts:307), but it only decides WHETHER the redirect
// runs; nothing of it is in the target. A value read only inside the `if (…)`
// head that guards a sink call does not reach the sink. The same value inside
// the call, or anywhere after the call starts, still does.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const CrossFileTaint = require('../src/modules/cross-file-taint.js');

async function sinks(src) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-taint-cond-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/app.js'), src);
    const checks = [];
    await new CrossFileTaint().run({ addCheck(rule, passed, meta = {}) { checks.push({ rule, passed, ...meta }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && c.severity === 'error').map((c) => c.rule.split(':').slice(0, 3).join(':'));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

// `rate` is request-derived: built from a value read off the request.
const hono = (body) => `app.post('/cb', async (c) => {\n  const email = c.req.query('email');\n  const rate = await checkSignupRateLimit(clientIpFrom((h) => c.req.header(h)), email);\n  const next = c.req.query('next');\n${body}\n});\n`;
const express = (body) => `app.post('/x', async (req, res) => {\n  const input = req.body.input;\n${body}\n});\n`;

describe('crossFileTaint — a value read only in the guarding if-head does not reach the sink', () => {
  it('sazvy auth.ts:538: if (!rate.allowed) return c.redirect(constant)', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (!rate.allowed) return c.redirect(`${WEB_URL}/login?error=signup_rate_limited`);')), []);
  });
  it('braced and awaited forms, and a nested call in the condition', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (!rate.allowed) { return c.redirect(LOGIN_URL); }')), []);
    assert.deepStrictEqual(await sinks(hono('  if (isBlocked(rate, limits())) return await c.redirect(LOGIN_URL);')), []);
    assert.deepStrictEqual(await sinks(hono('  } else if (!rate.allowed) return c.redirect(LOGIN_URL);')), []);
  });
  it('other call sinks: if (input) exec(CONSTANT) / readFileSync(FIXED)', async () => {
    assert.deepStrictEqual(await sinks(express('  if (input) exec(REBUILD_COMMAND);')), []);
    assert.deepStrictEqual(await sinks(express('  if (input.length > 3) return fs.readFileSync(FIXED_PATH);')), []);
  });
});

describe('crossFileTaint — the value in or after the sink call still fires', () => {
  it('the guarded value is also the target: if (next) return c.redirect(next)', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (next) return c.redirect(next);')), ['taint:sink:redirect']);
  });
  it('a property of the condition value is the target: c.redirect(rate.next)', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (!rate.allowed) return c.redirect(rate.next);')), ['taint:sink:redirect']);
  });
  it('a different tainted value is the target', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (!rate.allowed) return c.redirect(next);')), ['taint:sink:redirect']);
  });
  // Review of 1aee2d84a: three real open redirects the first version hid.
  it('an assignment in the head hands the value to the name the call uses', async () => {
    assert.deepStrictEqual(await sinks(hono('  let t; if ((t = next)) c.redirect(t);')), ['taint:sink:redirect']);
    assert.deepStrictEqual(await sinks(hono("  let u;\n  if ((u = next + '/x')) return c.redirect(u);")), ['taint:sink:redirect']);
  });
  it('a call that does not close on the line keeps the whole line', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (email) return c.redirect(\n    next);')), ['taint:sink:redirect']);
  });
  it('comparisons and arrows in the head are not assignments', async () => {
    assert.deepStrictEqual(await sinks(hono('  if (rate.count >= 3 && rate.scope !== "ip" && [1].some((n) => n === rate.n)) return c.redirect(LOGIN_URL);')), []);
  });
  it('a ternary or && is not an if-head: the whole line is still read', async () => {
    assert.deepStrictEqual(await sinks(express('  input && exec(input);')), ['taint:sink:exec']);
    assert.deepStrictEqual(await sinks(express('  const out = ok ? exec(input) : null;')), ['taint:sink:exec']);
  });
  it('other call sinks with the value in the call', async () => {
    assert.deepStrictEqual(await sinks(express('  if (input) exec(input);')), ['taint:sink:exec']);
    assert.deepStrictEqual(await sinks(express('  if (ready) return fs.readFileSync(input);')), ['taint:sink:file-read']);
  });
  it('sql and assignment sinks keep the whole line', async () => {
    assert.deepStrictEqual(await sinks(express('  if (input) el.innerHTML = input;')), ['taint:sink:dom-inject']);
    assert.deepStrictEqual(await sinks(express('  if (input) await db.execute(input);')), ['taint:sink:sql-query']);
  });
});
