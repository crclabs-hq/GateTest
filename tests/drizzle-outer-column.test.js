'use strict';
const { describe, it, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const DataIntegrityModule = require('../src/modules/data-integrity');

const FIX = path.join(__dirname, 'fixtures', 'drizzle-outer-column');
const RULE = 'data:drizzle-unqualified-subquery-column';
const NOT_CHECKED = 'data:drizzle-unqualified-subquery-not-checked';

/**
 * Drizzle renders a column interpolated into a selected sql`` fragment
 * unqualified, so inside a correlated subquery it binds to the subquery's own
 * table when that table has a column of that name. Each fixture is a minimal
 * shape of a real defect (Sazvy email-query / outbound-rows / transfer script)
 * or of the idiom beside it that must stay quiet.
 */
describe('data-integrity — Drizzle outer column inside a selected subquery', () => {
  let tmp;
  beforeEach(() => { tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-di-drzoc-')); });
  afterEach(() => { fs.rmSync(tmp, { recursive: true, force: true }); });

  function plant(rel, content) {
    const abs = path.join(tmp, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content);
  }
  const fixture = (name) => fs.readFileSync(path.join(FIX, name), 'utf-8');
  async function scan(files, edit = (s) => s) {
    plant('package.json', '{"name":"t","version":"1.0.0"}\n');
    plant('src/schema.ts', fixture('schema.ts'));
    for (const f of files) plant(`src/${f}`, edit(fixture(f)));
    const checks = [];
    await new DataIntegrityModule().run({ addCheck(name, passed, d = {}) { checks.push({ name, passed, ...d }); } }, { projectRoot: tmp });
    return checks;
  }
  const fired = (checks, id = RULE) => checks.filter((c) => c.name.startsWith(id) && !c.passed);

  it('FIRES: threadLength — alias of the outer table inside a select field (error)', async () => {
    const f = fired(await scan(['fires-select-field.ts']));
    assert.strictEqual(f.length, 2, 'messageId and id both bind to e2');
    assert.ok(f.every((c) => c.severity === 'error' && c.file === 'src/fires-select-field.ts'));
    assert.ok(f.some((c) => /emails\.id/.test(c.message)));
  });
  it('FIRES: a helper returning the predicate, used as a select field in another function', async () => {
    const f = fired(await scan(['fires-helper-predicate.ts']));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].name, /fires-helper-predicate\.ts:4$/);
    assert.match(f[0].message, /delivery_results/);
  });
  it('FIRES: a field map returned by a function passed to .select()', async () => {
    const f = fired(await scan(['fires-field-map.ts']));
    assert.strictEqual(f.length, 1);
    assert.match(f[0].message, /bare `"id"`/);
  });
  it('FIRES: .returning({...}) on a delete', async () => {
    assert.strictEqual(fired(await scan(['fires-returning.ts'])).length, 1);
  });

  it('QUIET: the same fragments in .where() / .orderBy() (columns render qualified)', async () => {
    const checks = await scan(['quiet-where-only.ts']);
    assert.strictEqual(fired(checks).length + fired(checks, NOT_CHECKED).length, 0);
  });
  it('QUIET: a subquery over a set-returning function (jsonb_array_elements) has no column of that name', async () => {
    const checks = await scan(['quiet-function-source.ts']);
    assert.strictEqual(fired(checks).length + fired(checks, NOT_CHECKED).length, 0);
  });
  it('QUIET: a select with an innerJoin renders qualified; FIRES the moment the join goes', async () => {
    assert.strictEqual(fired(await scan(['quiet-join-qualifies.ts'])).length, 0);
    const dropped = (s) => s.replace(/\s*\.innerJoin\([^;]*\)/, '');
    assert.ok(!/innerJoin/.test(dropped(fixture('quiet-join-qualifies.ts'))), 'control edit really removes the join');
    assert.strictEqual(fired(await scan(['quiet-join-qualifies.ts'], dropped)).length, 1);
  });
  it('QUIET: no table the subquery reads has a column of that name', async () => {
    const checks = await scan(['quiet-no-inner-name.ts']);
    assert.strictEqual(fired(checks).length + fired(checks, NOT_CHECKED).length, 0);
  });
  it('QUIET: the outer column is qualified in the SQL text', async () => {
    const checks = await scan(['quiet-qualified-text.ts']);
    assert.strictEqual(fired(checks).length + fired(checks, NOT_CHECKED).length, 0);
  });

  it('NOT CHECKED: an inner table with no schema is a warning that says so, never an error', async () => {
    const checks = await scan(['warn-unresolved-inner.ts']);
    assert.strictEqual(fired(checks).length, 0);
    const w = fired(checks, NOT_CHECKED);
    assert.strictEqual(w.length, 1);
    assert.strictEqual(w[0].severity, 'warning');
    assert.match(w[0].message, /^NOT CHECKED/);
    assert.match(w[0].message, /legacy_rows/);
  });
  it('a repo with no Drizzle schema is not judged', async () => {
    plant('package.json', '{"name":"t"}\n');
    plant('src/a.ts', "import { sql } from 'drizzle-orm';\nexport const q = (db) => db.select({ n: sql`(SELECT 1 FROM x WHERE x.id = ${a.id})` }).from(a);\n");
    const checks = [];
    await new DataIntegrityModule().run({ addCheck(n, p, d = {}) { checks.push({ name: n, passed: p, ...d }); } }, { projectRoot: tmp });
    assert.strictEqual(fired(checks).length + fired(checks, NOT_CHECKED).length, 0);
  });
});
