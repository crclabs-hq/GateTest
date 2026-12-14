// dataIntegrity — a SQL template whose every interpolation is an identifier-quoter
// call is not an injection. Issue #25431 (Merjax full-suite run, 2026-11-21):
// `source.query(\`SELECT * FROM ${q(table)}\`)` in src/db/move.ts:236, where
// `q()` double-quotes a pg_catalog identifier, was a blocking "Possible SQL
// injection". A quoted identifier cannot carry a value into the statement.
// One unquoted hole beside a quoted one is still reported.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const DataIntegrity = require('../src/modules/data-integrity');

async function sqlFindings(body) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-di-quoted-'));
  try {
    fs.mkdirSync(path.join(root, 'src', 'db'), { recursive: true });
    fs.writeFileSync(path.join(root, 'src', 'db', 'move.ts'), body);
    const r = { checks: [], addCheck(n, p, m) { this.checks.push({ name: n, passed: p, ...(m || {}) }); }, addInfo() {}, addWarning() {} };
    await new DataIntegrity().run(r, { projectRoot: root });
    return r.checks.filter((c) => !c.passed && /SQL injection/.test(c.message || '')).map((c) => c.line);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const HEAD = [
  'import type { Client } from "pg";',
  'export function q(ident: string): string {',
  '  return `"${ident.replace(/"/g, \'""\')}"`;',
  '}',
  '',
].join('\n');

describe('dataIntegrity — identifier-quoter interpolations (#25431)', () => {
  it('the Merjax move.ts:236 shape is not reported', async () => {
    const body = HEAD + [
      'export async function copy(source: Client, table: string) {',
      '  const rows = await source.query(`SELECT * FROM ${q(table)}`);',
      '  return rows;',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await sqlFindings(body), []);
  });

  it('the multi-line move.ts:300 shape (two quoted holes, positional values) is not reported', async () => {
    const body = HEAD + [
      'export async function reseed(target: Client, t: string, c: string) {',
      '  await target.query(',
      '    `SELECT setval(pg_get_serial_sequence($1, $2), COALESCE((SELECT MAX(${q(c)}) FROM ${q(t)}), 0) + 1, false)`,',
      '    [t, c],',
      '  );',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await sqlFindings(body), []);
  });

  it('every recognised quoter is honoured', async () => {
    const body = HEAD + [
      'export async function names(db: Client, sql: S, t: string) {',
      '  await db.query(`SELECT 1 FROM ${quoteIdent(t)}`);',
      '  await db.query(`SELECT 1 FROM ${quoteIdentifier(t)}`);',
      '  await db.query(`SELECT 1 FROM ${db.escapeIdentifier(t)}`);',
      '  await db.query(`SELECT 1 FROM ${sql.identifier(t)}`);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await sqlFindings(body), []);
  });

  it('NEGATIVE CONTROL: a bare interpolation is still reported', async () => {
    const body = HEAD + 'export const f = (db: Client, id: string) => db.query(`SELECT * FROM users WHERE id = ${id}`);\n';
    assert.deepStrictEqual(await sqlFindings(body), [5]);
  });

  it('NEGATIVE CONTROL: a value hole beside a quoted identifier is still reported', async () => {
    const body = HEAD + 'export const f = (db: Client, t: string, id: string) => db.query(`SELECT * FROM ${q(t)} WHERE id = ${id}`);\n';
    assert.deepStrictEqual(await sqlFindings(body), [5]);
  });

  it('NEGATIVE CONTROL: a quoter wrapping a concatenation or a nested call is still reported', async () => {
    const body = HEAD + [
      'export async function g(db: Client, t: string, id: string) {',
      '  await db.query(`SELECT * FROM ${q(t) + id}`);',
      '  await db.query(`SELECT * FROM ${q(pick(id))}`);',
      '  await db.query(`SELECT * FROM ${unsafeQuote(t)}`);',
      '}',
      '',
    ].join('\n');
    assert.deepStrictEqual(await sqlFindings(body), [6, 7, 8]);
  });
});
