'use strict';

// `requireActor` (the Mission Control guard) is the same family as
// requireAdmin / requirePrincipal / requireMember: the `Actor` suffix is an auth
// noun in the guard vocabulary. Control pair: the real shape stays quiet, and
// the neighbours that are not a guard still fire.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const AuthBypass = require('../src/modules/auth-bypass');

async function findings(content, rel = 'app/api/control/actions/[name]/route.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-actor-'));
  try {
    const full = path.join(root, rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const HEAD = 'import { requireActor } from "@/app/lib/control/authz";\n';
const post = (body) => `${HEAD}export async function POST(req: Request) {\n${body}\n  return Response.json({ ok: true });\n}\n`;

describe('authBypass -- requireActor guard', () => {
  it('QUIET: assigned result checked, failure returns the response', async () => {
    const f = await findings(post([
      '  const auth = await requireActor(req, { role: "admin", mutating: true });',
      '  if (!auth.ok) return auth.response;',
    ].join('\n')));
    assert.equal(f.length, 0);
  });

  it('FIRES: requireActor named only in a comment', async () => {
    assert.equal((await findings(post('  // TODO requireActor(req) goes here'))).length, 1);
  });

  it('FIRES: requireActor defined but never called', async () => {
    const f = await findings([
      'async function requireActor(req: Request) { return { ok: true as const }; }',
      'export async function POST(req: Request) { return Response.json({ ok: true }); }',
      '',
    ].join('\n'));
    assert.equal(f.length, 1);
  });
});
