'use strict';

// A callee that catches and logs its own failure makes the caller's outer
// `.catch(() => undefined)` belt-and-braces. The follow is one level, via
// src/core/never-rejects.js (same file or a relative import).

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ErrorSwallowModule = require('../src/modules/error-swallow');

async function scan(files) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-es-logcallee-'));
  try {
    for (const [rel, body] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, body);
    }
    const checks = [];
    await new ErrorSwallowModule().run({ checks, addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: root });
    return checks.filter((c) => c.name.startsWith('error-swallow:catch-noop:') && c.severity === 'error').length;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const HELPER = [
  'export async function record(row: Row): Promise<void> {',
  '  try {',
  '    await db.insert(rows).values(row);',
  '  } catch (err) {',
  '    console.error("[record] failed:", err);',
  '  }',
  '}',
  '',
].join('\n');
const CALLER = (imp) => `${imp}\nexport async function f(r: Row) {\n  await record(r).catch(() => undefined);\n}\n`;

describe('error-swallow catch-noop: callee that logs internally', () => {
  it('QUIET: relative import of a helper that catches and logs', async () => {
    assert.strictEqual(await scan({ 'src/helper.ts': HELPER, 'src/a.ts': CALLER('import { record } from "./helper";') }), 0);
  });
  it('QUIET: helper defined in the same file', async () => {
    assert.strictEqual(await scan({ 'src/a.ts': `${HELPER}${CALLER('')}` }), 0);
  });
  it('FIRES: helper with no internal catch', async () => {
    const bare = 'export async function record(row: Row): Promise<void> {\n  await db.insert(rows).values(row);\n}\n';
    assert.strictEqual(await scan({ 'src/helper.ts': bare, 'src/a.ts': CALLER('import { record } from "./helper";') }), 1);
  });
  it('FIRES: unresolvable (package) import', async () => {
    assert.strictEqual(await scan({ 'src/a.ts': CALLER('import { record } from "some-package";') }), 1);
  });
});
