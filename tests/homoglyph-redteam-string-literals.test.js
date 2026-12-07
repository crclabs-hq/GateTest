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

async function bidiFindings(tmp, rel, content) {
  const full = path.join(tmp, rel);
  fs.mkdirSync(path.dirname(full), { recursive: true });
  fs.writeFileSync(full, content);
  const checks = [];
  await new HomoglyphModule().run(
    { addCheck(name, passed, details = {}) { checks.push({ name, passed, ...details }); } },
    { projectRoot: tmp },
  );
  return checks.filter((c) => c.name && c.name.startsWith('homoglyph:bidi-override:'));
}

async function bidiSeverity(tmp, rel, content) {
  const hits = await bidiFindings(tmp, rel, content);
  assert.ok(hits.length >= 1, `expected bidi-override finding for ${rel}`);
  return hits[0].severity;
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

  it('QUIET/INFO: bidi-override on line 2 of multi-line template literal under tests/redteam/ is info', async () => {
    assert.equal(
      await bidiSeverity(tmp, 'tests/redteam/multiline.test.ts', 'const p = `line 1\nline 2 \u202E hidden`;\n'),
      'info',
    );
  });

  it('QUIET/INFO: bidi-override inside nested string inside ${...} hole under tests/redteam/ is info', async () => {
    assert.equal(
      await bidiSeverity(tmp, 'tests/redteam/nested.test.ts', 'const p = `prefix ${"nested \u202E"} suffix`;\n'),
      'info',
    );
  });

  it('QUIET/INFO: bidi-override inside Python triple-quoted string under tests/redteam/ is info', async () => {
    assert.equal(
      await bidiSeverity(tmp, 'tests/redteam/test_bidi.py', 'payload = """\nhello \u202E world\n"""\n'),
      'info',
    );
  });

  it('QUIET/INFO + CONTROL: CRLF line endings classify string vs comment accurately', async () => {
    const hits = await bidiFindings(
      tmp,
      'tests/redteam/crlf.test.ts',
      'const p = "hello \u202E";\r\n// comment \u202E\r\n',
    );
    assert.equal(hits.length, 2);
    assert.equal(hits[0].severity, 'info');
    assert.equal(hits[1].severity, 'warning');
  });

  it('CONTROL: bidi-override in comment under tests/redteam/ stays warning', async () => {
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/enquiries.test.ts', 'const x = 1; // Trojan \u202E comment\n'), 'warning');
  });

  it('CONTROL: bidi-override in comment AFTER multi-line template literal stays warning', async () => {
    const src = 'const s = `line 1\nline 2`;\n// Trojan \u202E comment\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/after-tpl.test.ts', src), 'warning');
  });

  it('CONTROL: bidi-override in block comment INSIDE ${...} template hole stays warning', async () => {
    const src = 'const s = `prefix ${ /* Trojan \u202E */ val }`;\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/hole-block.test.ts', src), 'warning');
  });

  it('CONTROL: bidi-override in line comment INSIDE ${...} template hole stays warning', async () => {
    const src = 'const s = `prefix ${\n  // Trojan \u202E comment\n  val\n}`;\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/hole-line.test.ts', src), 'warning');
  });

  it('CONTROL: bidi-override in identifier INSIDE ${...} template hole stays warning', async () => {
    const src = 'const s = `prefix ${x\u202E}`;\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/hole-ident.test.ts', src), 'warning');
  });

  it('CONTROL: bidi-override in Python # comment AFTER triple-quoted docstring stays warning', async () => {
    const src = '"""\ndocstring\n"""\n# Trojan \u202E comment\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/test_doc.py', src), 'warning');
  });

  it('CONTROL: bidi-override in Python # comment AFTER single-triple-quoted docstring stays warning', async () => {
    const src = "'''\ndocstring\n'''\n# Trojan \u202E comment\n";
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/test_doc_sq.py', src), 'warning');
  });

  it('CONTROL: bidi-override in Python f-string expression hole stays warning', async () => {
    const src = 'x = f"prefix {name\u202E} suffix"\n';
    assert.equal(await bidiSeverity(tmp, 'tests/redteam/test_fstr.py', src), 'warning');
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
