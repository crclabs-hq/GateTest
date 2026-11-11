'use strict';
// documentation:exactly-once. Shape taken from a real defect (issue 21430,
// item 6): a status document carried five banner blocks after merges; the gate
// read the first. BEFORE fires and lists every line; AFTER is quiet.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDir } = require('./helpers/tmp-dir');
const DocumentationModule = require('../src/modules/documentation');

const BANNER = '> **GROUND TRUTH (measured at T):** the service serves commit abc.';
const BEFORE = ['# Status', '', BANNER, '', 'notes', BANNER.replace('abc', 'def'), 'more', BANNER, '', BANNER, '', BANNER, 'end', ''].join('\n');
const AFTER = ['# Status', '', BANNER, '', 'notes', 'more', 'end', ''].join('\n');
const PAT = '^> \\*\\*GROUND TRUTH';

async function run(files, exactlyOnce) {
  const root = makeTempDir('gt-eo-');
  fs.writeFileSync(path.join(root, 'README.md'), '# R\n');
  for (const [rel, text] of Object.entries(files)) fs.writeFileSync(path.join(root, rel), text);
  const checks = [];
  const result = { addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } };
  const config = { projectRoot: root, modules: { documentation: exactlyOnce === undefined ? {} : { exactlyOnce } } };
  await new DocumentationModule().run(result, config);
  return checks.filter((c) => c.name.startsWith('documentation:exactly-once:') || (c.notChecked && /exactlyOnce/.test(c.message || '')));
}
const entry = (pattern, file = 'S.md') => ({ file, pattern, label: 'banner' });

describe('exactly-once: FIRES', () => {
  it('five banner lines, all listed (before fixture)', async () => {
    const [c] = await run({ 'S.md': BEFORE }, [entry(PAT)]);
    assert.strictEqual(c.passed, false);
    assert.strictEqual(c.severity, 'error');
    assert.match(c.message, /5 lines match.*: 3, 6, 8, 10, 12/);
  });
  it('zero matches: the marker is missing', async () => {
    const [c] = await run({ 'S.md': AFTER }, [entry('^NOPE')]);
    assert.strictEqual(c.passed, false);
    assert.match(c.message, /missing/);
  });
  it('matches only inside a fence count as zero', async () => {
    const [c] = await run({ 'S.md': '# S\n```\n' + BANNER + '\n```\n' }, [entry(PAT)]);
    assert.strictEqual(c.passed, false);
    assert.match(c.message, /missing/);
  });
  it('two entries for one file are judged alone', async () => {
    const r = await run({ 'S.md': BEFORE + '\nTAIL one\n' }, [entry(PAT), entry('^TAIL')]);
    assert.strictEqual(r.length, 2);
    assert.strictEqual(r[0].passed, false);
    assert.strictEqual(r[1].passed, true);
    assert.notStrictEqual(r[0].name, r[1].name);
  });
});

describe('exactly-once: QUIET / NOT CHECKED', () => {
  it('exactly one match passes (after fixture)', async () => {
    const [c] = await run({ 'S.md': AFTER }, [entry(PAT)]);
    assert.strictEqual(c.passed, true);
  });
  it('a banner quoted in a fenced example is not counted', async () => {
    const [c] = await run({ 'S.md': AFTER + '```\n' + BANNER + '\n```\n' }, [entry(PAT)]);
    assert.strictEqual(c.passed, true);
  });
  it('no configuration: silent', async () => {
    assert.deepStrictEqual(await run({ 'S.md': BEFORE }, undefined), []);
    assert.deepStrictEqual(await run({ 'S.md': BEFORE }, []), []);
  });
  it('invalid regex, over-long and nested-quantifier patterns are NOT CHECKED', async () => {
    for (const p of ['([', 'a'.repeat(301), '(a+)+$']) {
      const [c] = await run({ 'S.md': AFTER }, [entry(p)]);
      assert.strictEqual(c.notChecked, true, p.slice(0, 10));
      assert.notStrictEqual(c.passed, true);
    }
  });
  it('a missing file or a path outside the repo is NOT CHECKED', async () => {
    for (const f of ['gone.md', '../outside.md']) {
      const [c] = await run({}, [entry(PAT, f)]);
      assert.strictEqual(c.notChecked, true, f);
      assert.match(c.message, /file/);
    }
  });
  it('a line over 2,000 characters is not tested', async () => {
    const [c] = await run({ 'S.md': AFTER + BANNER + 'x'.repeat(2100) + '\n' }, [entry(PAT)]);
    assert.strictEqual(c.passed, true);
  });
});
