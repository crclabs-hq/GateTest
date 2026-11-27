'use strict';

// KI 259 / KI 261 (GT-F.263). Triple-quote tracking in _scanPy used to open a
// phantom docstring on the CLOSING line of an assignment string and then skip
// the rest of the file; and files over 5 MB were skipped with no word.

const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { ScanLimits } = require('../src/core/scan-limits');
const CookieSecurityModule = require('../src/modules/cookie-security');

function makeResult() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}
async function run(projectRoot, maxFileSize) {
  const result = makeResult();
  const mod = new CookieSecurityModule();
  // The engine's own ceiling (1 MiB) refuses big files first; lifting it is what
  // lets a file past this module's 5 MB read ceiling reach the module.
  if (maxFileSize !== undefined) mod._scanLimits = new ScanLimits({ maxFileSize, projectRoot });
  await mod.run(result, { projectRoot });
  return result;
}
const BAD = 'resp.set_cookie("sessionid","v",httponly=False)';
const hits = (r) => r.checks.filter((c) => !c.passed && c.name.startsWith('cookie-sec:py-fastapi-httponly-false'));

describe('cookieSecurity — Python triple-quoted strings', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cookie-py-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });
  const scan = async (src) => { fs.writeFileSync(path.join(tmp, 'app.py'), src); return hits(await run(tmp)); };

  const fires = {
    'multi-line assignment string': `x = """\nfoo\n"""\n${BAD}\n`,
    'bare docstring': `"""\nmodule doc\n"""\n${BAD}\n`,
    "triple single quotes": `x = '''\nfoo\n'''\n${BAD}\n`,
    'f-string triple': `x = f"""\n{a}\n"""\n${BAD}\n`,
    'rb prefix': `x = rb'''\nfoo\n'''\n${BAD}\n`,
    'open and close on one line': `x = """a"""\n${BAD}\n`,
    'escaped quote inside': `x = """\na \\""" b\n"""\n${BAD}\n`,
    "''' inside a \"\"\" block": `x = """\nit's ''' here\n"""\n${BAD}\n`,
    'code after the closer on the same line': `x = """\nfoo\n"""; ${BAD}\n`,
    'a hash inside a string is not a comment': `x = "#"; ${BAD}\n`,
  };
  for (const [name, src] of Object.entries(fires)) {
    it(`fires after: ${name}`, async () => { assert.strictEqual((await scan(src)).length, 1); });
  }

  const quiet = {
    'inside a """ block': `x = """\n${BAD}\n"""\n`,
    "inside a ''' block": `x = '''\n${BAD}\n'''\n`,
    'in a bare docstring': `def f():\n    """\n    ${BAD}\n    """\n`,
    'on the opener line': `x = """${BAD}\n"""\n`,
  };
  for (const [name, src] of Object.entries(quiet)) {
    it(`stays quiet: ${name}`, async () => { assert.strictEqual((await scan(src)).length, 0); });
  }
});

describe('cookieSecurity — oversize files are not checked, never a pass', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-cookie-big-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  it('reports a not-checked info for a file over 5 MB', async () => {
    fs.writeFileSync(path.join(tmp, 'big.py'), `${BAD}\n` + '#'.repeat(5 * 1024 * 1024 + 10));
    const r = await run(tmp, 0);
    const c = r.checks.filter((x) => x.name === 'cookie-sec:not-checked:oversize:big.py');
    assert.strictEqual(c.length, 1);
    assert.strictEqual(c[0].passed, false);
    assert.strictEqual(c[0].notChecked, true);
    assert.strictEqual(c[0].severity, 'info');
    assert.strictEqual(hits(r).length, 0);
  });

  it('control: a normal file raises no not-checked', async () => {
    fs.writeFileSync(path.join(tmp, 'small.py'), `${BAD}\n`);
    const r = await run(tmp);
    assert.strictEqual(r.checks.filter((x) => x.notChecked).length, 0);
    assert.strictEqual(hits(r).length, 1);
  });
});
