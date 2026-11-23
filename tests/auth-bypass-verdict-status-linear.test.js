'use strict';

// A refusal status taken from the verdict (`res.status(a.status)`) is read by a tokeniser, not a regex over
// whitespace. The first build chained four adjacent `\s*` around two optional groups: `return res.status(a.status`
// plus N spaces plus `x)` cost 241 ms at N=1000, 1757 ms at 2000 and 13.6 s at 4000 on one route (review of #9982).
// The control is the growth of CPU time with the input (bounded-work), so the verdict does not depend on the machine.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const AuthBypass = require('../src/modules/auth-bypass');
const { assertNotSuperlinear } = require('./helpers/bounded-work');

const SOURCE = (denial) => [
  "const { tallrigAuth } = require('./tallrig-auth');",
  'function mount(app, token) {',
  '  const guard = (req, res, next) => {',
  '    const a = tallrigAuth(req.headers.authorization, token);',
  `    if (!a.ok) ${denial}`,
  '    next();',
  '  };',
  "  app.post('/api/heartbeat/tallrig-b', guard, (req, res) => { db.save(req.body); res.json({ ok: true }); });",
  '}',
  'module.exports = { mount };',
].join('\n');

async function unprotected(denial) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-authbypass-status-'));
  try {
    const full = path.join(root, 'src/lib/tallrig-routes.js');
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, SOURCE(denial));
    const checks = [];
    await new AuthBypass().run({ addCheck(id, passed, meta) { checks.push({ id, passed, meta: meta || {} }); } }, { projectRoot: root });
    return checks.filter((c) => !c.passed && /unprotected/i.test(JSON.stringify(c))).length;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

describe('authBypass: reading the verdict\'s own status is linear in the statement length', () => {
  // Each shape is the near-miss that made the old regex backtrack: the whole statement is valid up to the last token.
  const HOSTILE = {
    'spaces then a stray token': (n) => `return res.status(a.status${' '.repeat(n)}x);`,
    'spaces after the operator': (n) => `return res.status(a.status ||${' '.repeat(n)}x);`,
    'spaces before the field': (n) => `return res.status(a${' '.repeat(n)}.status${' '.repeat(n)}x);`,
    'tabs and newlines': (n) => `return res.sendStatus(a.status${'\t\n '.repeat(n)}x);`,
  };
  for (const [label, make] of Object.entries(HOSTILE)) {
    it(`${label}: 8x the whitespace costs well under 8^1.5 the CPU time`, async () => {
      await assertNotSuperlinear(
        assert,
        `verdict status ${label}`,
        (n) => { const denial = make(n); return () => unprotected(denial); },
        { sizes: [200, 1600], samplingBudgetMs: 3000 },
      );
    });
  }

  // Control pair: the tokeniser still decides the same way as the regex did on every legal and illegal shape.
  const QUIET = [
    'return res.status(a.status).end();',
    'return res.status( a.status ).end();',
    'return res.status(a?.status).end();',
    'return res.status(a.statusCode).end();',
    'return res.status(a.status || 401).end();',
    'return res.status(a.status ?? 403).end();',
    'return res.sendStatus(a.status);',
    'return res.sendStatus( a.statusCode || 401 );',
  ];
  const FIRES = [
    'return res.status(cfg.code).end();',
    'return res.status(b.status).end();',
    'return res.status(a.statusText).end();',
    'return res.status(a.status || cfg.code).end();',
    'return res.status(a.status || 4000).end();',
    'return res.status(a.status, 200).end();',
    'return res.status(xa.status).end();',
    'return res.sendStatus(cfg.code);',
    'return res.status(a.status',
  ];
  for (const d of QUIET) it(`QUIET: ${d}`, async () => assert.equal(await unprotected(d.includes('.end()') || d.includes(';') ? d : `${d};`), 0));
  for (const d of FIRES) it(`FIRES: ${d}`, async () => assert.equal(await unprotected(d.endsWith(';') ? d : `${d};`), 1));
});
