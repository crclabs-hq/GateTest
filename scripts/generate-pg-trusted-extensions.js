#!/usr/bin/env node
'use strict';

/**
 * Generates src/core/pg-trusted-extensions.json: the extensions PostgreSQL
 * marks `trusted = true` in their .control file, i.e. the ones a non-superuser
 * with CREATE on the database may install (CREATE EXTENSION docs, "trusted").
 *
 * Generated over typed (Doctrine #7): the list is read from the control files
 * of one pinned PostgreSQL tag, never written by hand. The sql-migrations
 * rule `pg-untrusted-extension` imports the result through
 * src/core/pg-privileges.js.
 *
 *   node scripts/generate-pg-trusted-extensions.js            # fetch from the postgres mirror
 *   node scripts/generate-pg-trusted-extensions.js --from DIR # a PostgreSQL source checkout
 *   node scripts/generate-pg-trusted-extensions.js --check    # exit 1 when the committed file is stale
 */

const fs = require('fs');
const path = require('path');

const PG_TAG = 'REL_17_6';
const PG_VERSION = '17.6';
const OUT = path.join(__dirname, '..', 'src', 'core', 'pg-trusted-extensions.json');
const RAW = `https://raw.githubusercontent.com/postgres/postgres/${PG_TAG}`;
const API = 'https://api.github.com/repos/postgres/postgres/contents';
const SOURCE_DIRS = ['contrib', 'src/pl'];

function parseControl(text) {
  return { trusted: /^\s*trusted\s*=\s*(true|on|yes|1)\b/mi.test(text) };
}

async function getJson(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'gatetest-generator' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
}

async function fromNetwork() {
  const found = [];
  for (const dir of SOURCE_DIRS) {
    const entries = await getJson(`${API}/${dir}?ref=${PG_TAG}`);
    for (const e of entries.filter((x) => x.type === 'dir')) {
      const files = await getJson(`${API}/${e.path}?ref=${PG_TAG}`);
      for (const f of files.filter((x) => x.name.endsWith('.control'))) {
        const r = await fetch(`${RAW}/${f.path}`);
        if (r.ok) found.push({ name: f.name.replace(/\.control$/, ''), ...parseControl(await r.text()) });
      }
    }
  }
  return found;
}

function fromDir(root) {
  const found = [];
  for (const dir of SOURCE_DIRS) {
    const base = path.join(root, dir);
    for (const d of fs.readdirSync(base, { withFileTypes: true }).filter((x) => x.isDirectory())) {
      for (const f of fs.readdirSync(path.join(base, d.name)).filter((n) => n.endsWith('.control'))) {
        found.push({ name: f.replace(/\.control$/, ''), ...parseControl(fs.readFileSync(path.join(base, d.name, f), 'utf-8')) });
      }
    }
  }
  return found;
}

function build(found) {
  const bundled = found.map((e) => e.name);
  const doc = {
    generatedBy: 'scripts/generate-pg-trusted-extensions.js',
    source: `https://github.com/postgres/postgres/tree/${PG_TAG} (contrib/*/*.control and src/pl/*/*.control, key "trusted")`,
    postgresVersion: PG_VERSION,
    note: 'Bundled extensions only. A third-party extension (pgvector, postgis, pg_cron, timescaledb) is never trusted by this list. Trusted since PG 13; installable by a non-superuser holding CREATE on the database.',
    trusted: found.filter((e) => e.trusted).map((e) => e.name).sort(),
    bundledNotTrusted: found.filter((e) => !e.trusted).map((e) => e.name).sort(),
  };
  if (bundled.length < 20 || doc.trusted.length < 10) {
    throw new Error(`implausible result: ${bundled.length} controls, ${doc.trusted.length} trusted`);
  }
  return `${JSON.stringify(doc, null, 2)}\n`;
}

async function main() {
  const argv = process.argv.slice(2);
  const fromIdx = argv.indexOf('--from');
  const text = build(fromIdx >= 0 ? fromDir(argv[fromIdx + 1]) : await fromNetwork());
  if (argv.includes('--check')) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf-8') : '';
    if (cur !== text) { process.stderr.write('pg-trusted-extensions.json is stale\n'); process.exit(1); }
    return;
  }
  fs.writeFileSync(OUT, text);
  process.stdout.write(`wrote ${path.relative(process.cwd(), OUT)} (PG ${PG_VERSION})\n`);
}

main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });
