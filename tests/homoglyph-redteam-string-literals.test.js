'use strict';

// Issue #28478 §6 (nyilo.com): red-team tests deliberately construct Trojan
// Source string-literal inputs to verify the server rejects bidi overrides.
// Demote bidi-override to `info` ONLY inside string literals under a redteam
// test path; comments, identifiers, regular tests, and production code stay strict.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const HomoglyphModule = require('../src/modules/homoglyph');

async function bidiSeverity(tmp, rel, content) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const checks = [];
  await new HomoglyphModule().run(
    { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
    { projectRoot: tmp },
  );
  const hit = checks.find((c) => c.name && c.name.startsWith('homoglyph:bidi-override:'));
  assert.ok(hit, `expected bidi-override finding for ${rel}`);
  return hit.severity;
}

describe('homoglyph — redteam test string literals (#28478 §6)', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-hg-redteam-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('QUIET/INFO: bidi-override inside string literal under tests/redteam/ is info', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/enquiries.test.ts', 'const p = "hello \u202Eworld";\n'), 'info');
  });

  it('QUIET/INFO: bidi-override inside template literal under tests/red-team/ is info', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/red-team/trojan.test.js', 'const p = `hello \u2066hidden\u2069`;\n'), 'info');
  });

  it('CONTROL: bidi-override in comment under tests/redteam/ stays warning', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/enquiries.test.ts', 'const x = 1; // Trojan \u202E comment\n'), 'warning');
  });

  it('CONTROL: bidi-override in identifier under tests/redteam/ stays warning', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/enquiries.test.ts', 'const f\u202Eo = "safe";\n'), 'warning');
  });

  it('CONTROL: bidi-override in string AND comment on same redteam line stays warning', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/enquiries.test.ts', 'const p = "\u202E"; // also \u202E\n'), 'warning');
  });

  it('CONTROL: bidi-override in string in production src/redteam/ stays error', async () => {
    assert.equal(await bidiSeverity(tmp, 'src/redteam/payload.ts', 'export const p = "hello \u202Eworld";\n'), 'error');
  });

  it('CONTROL: bidi-override in regular non-redteam test file stays warning', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/regular.test.ts', 'const p = "hello \u202Eworld";\n'), 'warning');
  });
});
