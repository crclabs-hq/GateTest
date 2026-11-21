'use strict';

// KI 180 / GT-F.231: when neither the registration's parentheses nor the
// handler's brace body parse, extractHandlerBody falls back to a 300-char
// window. That window used to run past the next route registration, so an
// unguarded route directly above a guarded one was credited with the
// neighbour's `requireAdmin`. Synthetic fixtures. The shape that reaches the
// fallback: a registration call that is never closed, in a file with no
// balanced brace body after it.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(content) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-window-'));
  try {
    fs.mkdirSync(path.join(root, 'src'));
    fs.writeFileSync(path.join(root, 'src/server.js'), content);
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const routes = (f) => f.flatMap((x) => (x.meta.details || []).map((d) => `${d.method} ${d.route}`));
const H = 'const express = require("express");\nconst app = express();\n';
const UNGUARDED = "app.post('/api/admin/purge', purgeAll;\n";
const GUARDED = "app.post('/api/admin/ok', requireAdmin, other;\n";

describe('authBypass: the fallback window stops at the next route registration', () => {
  it('positive control: the shape really takes the 300-char fallback, cut at the neighbour', () => {
    const content = H + UNGUARDED + GUARDED;
    const at = content.indexOf("app.post('/api/admin/purge'");
    const body = AuthBypass.extractHandlerBody(content, at);
    assert.ok(body.startsWith("app.post('/api/admin/purge'"), 'a window, not a parsed call');
    assert.ok(!body.includes('requireAdmin'), 'the window must not reach the next registration');
    assert.equal(body.trimEnd(), UNGUARDED.trimEnd(), 'cut exactly at the next registration');
    // and the bound still holds when no neighbour follows
    const alone = AuthBypass.extractHandlerBody(H + UNGUARDED + ' '.repeat(400), H.length);
    assert.equal(alone.length, 300);
  });

  it('(a) unguarded admin write above a guarded one still fires', async () => {
    assert.deepEqual(routes(await findings(H + UNGUARDED + GUARDED)), ['POST /api/admin/purge']);
  });

  it('(b) the guarded route alone stays quiet', async () => {
    assert.deepEqual(routes(await findings(H + GUARDED)), []);
  });

  it('(b) swapped: guarded above unguarded reports the unguarded one exactly once', async () => {
    assert.deepEqual(routes(await findings(H + GUARDED + UNGUARDED)), ['POST /api/admin/purge']);
  });

  it('control: the unguarded route alone fires', async () => {
    assert.deepEqual(routes(await findings(H + UNGUARDED)), ['POST /api/admin/purge']);
  });

  it('control: a registration spelled in a comment does not cut the window (stays quiet, as on main)', async () => {
    const content = H + "app.post('/api/admin/a', // see app.get('/x', docs\n requireAdmin, other;\n";
    assert.deepEqual(routes(await findings(content)), []);
  });

  it('control: a registration spelled in a string does not cut the window (stays quiet)', async () => {
    const content = H + "app.post('/api/admin/a', log(\"app.get('/x', h)\"), requireAdmin, other;\n";
    assert.deepEqual(routes(await findings(content)), []);
  });
});
