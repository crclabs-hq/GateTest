// sql: the SQLite table-rebuild idiom is recognised by what it does (the shadow
// table is renamed over the original after the original's rows are copied in),
// not by what the shadow is called. Shape from Tallrig
// packages/db/migrations/0247_dns_audit_log_set_null.sql (shadow `dns_audit_log_new`,
// #17805). A DROP TABLE with no rebuild still fires.
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const SqlMigrationsModule = require('../src/modules/sql-migrations');
const { diffConfig } = require('./helpers/migration-diff');

async function names(sql) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-sql-shadow-'));
  try {
    fs.mkdirSync(path.join(root, 'migrations'), { recursive: true });
    fs.writeFileSync(path.join(root, 'migrations/0247.sql'), sql);
    const checks = [];
    await new SqlMigrationsModule().run({ addCheck(n, p, d = {}) { checks.push({ n, p, ...d }); } }, diffConfig(root));
    return checks.filter((c) => !c.p).map((c) => `${c.severity} ${c.n.split(':').slice(0, 2).join(':')}`);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}

const REBUILD = [
  'CREATE TABLE IF NOT EXISTS `dns_audit_log_new` (`id` text PRIMARY KEY NOT NULL, `zone_id` text REFERENCES dns_zones(id) ON DELETE SET NULL);',
  '--> statement-breakpoint',
  'INSERT OR IGNORE INTO `dns_audit_log_new` (`id`,`zone_id`)',
  'SELECT a.`id`, (SELECT z.`id` FROM `dns_zones` z WHERE z.`id` = a.`zone_id`)',
  'FROM `dns_audit_log` a;',
  '--> statement-breakpoint',
  'DROP TABLE `dns_audit_log`;',
  '--> statement-breakpoint',
  'ALTER TABLE `dns_audit_log_new` RENAME TO `dns_audit_log`;',
].join('\n');

describe('sql: rebuild idiom with a suffix-named shadow table (#17805)', () => {
  it('QUIET: _new shadow, copy, DROP, RENAME is not data loss', async () => {
    const out = await names(REBUILD);
    assert.ok(!out.some((x) => x.startsWith('error sql:drop-table')), JSON.stringify(out));
    assert.ok(out.includes('info sql:drop-table-rebuild'), JSON.stringify(out));
  });
  it('FIRES: the same sequence without the copy is a plain drop', async () => {
    const out = await names(REBUILD.replace(/INSERT OR IGNORE[\s\S]*?FROM `dns_audit_log` a;/, ''));
    assert.ok(out.includes('error sql:drop-table'), JSON.stringify(out));
  });
  it('FIRES: a DROP TABLE with no rebuild at all', async () => {
    assert.ok((await names('DROP TABLE accounts;')).includes('error sql:drop-table'));
  });
  it('FIRES: a rename into the name, with the copy taken from a different table', async () => {
    const sql = 'CREATE TABLE users_new (id INT);\nINSERT INTO users_new SELECT id FROM other;\nDROP TABLE users;\nALTER TABLE users_new RENAME TO users;\n';
    assert.ok((await names(sql)).includes('error sql:drop-table'));
  });
  it('FIRES: a copy with a WHERE filter loses rows (review G5)', async () => {
    const sql = 'ALTER TABLE users RENAME TO users_old;\nINSERT INTO users SELECT * FROM users_old WHERE active=1;\nDROP TABLE users_old;\n';
    assert.ok((await names(sql)).includes('error sql:drop-table'));
  });
  it('QUIET: an unconditional copy is a rebuild (review G6)', async () => {
    const sql = 'ALTER TABLE users RENAME TO users_old;\nCREATE TABLE users(id int);\nINSERT INTO users SELECT * FROM users_old;\nDROP TABLE users_old;\n';
    assert.ok(!(await names(sql)).includes('error sql:drop-table'));
  });
  it('FIRES: a copy filtered through a JOIN is not a full copy (re-review)', async () => {
    const sql = 'ALTER TABLE users RENAME TO users_old;\nINSERT INTO users SELECT u.* FROM users_old u INNER JOIN keep k ON k.id=u.id;\nDROP TABLE users_old;\n';
    assert.ok((await names(sql)).includes('error sql:drop-table'));
  });
  it('FIRES: a DISTINCT / GROUP BY copy is not a full copy (re-review)', async () => {
    const sql = 'ALTER TABLE users RENAME TO users_old;\nINSERT INTO users SELECT DISTINCT email FROM users_old GROUP BY email;\nDROP TABLE users_old;\n';
    assert.ok((await names(sql)).includes('error sql:drop-table'));
  });
});
