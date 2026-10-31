#!/usr/bin/env node
'use strict';

/**
 * Generates src/core/pg-trusted-extensions.json: per PostgreSQL MAJOR version,
 * the bundled extensions whose .control file says `trusted = true`, i.e. the
 * ones a non-superuser with CREATE on the database may install.
 *
 * Generated over typed (Doctrine #7). OFFLINE by default: pass one source
 * checkout per major, `--from 16=DIR --from 17=DIR`, where DIR holds
 * `contrib/` and `src/pl/` of that release (a sparse clone of the postgres
 * tag is enough). The unauthenticated GitHub API allows 60 requests an hour
 * and the scan needs ~120, so the network path is opt-in: `--fetch`.
 *
 *   node scripts/generate-pg-trusted-extensions.js --from 16=DIR --from 17=DIR
 *   node scripts/generate-pg-trusted-extensions.js --check --from 16=DIR --from 17=DIR
 *   node scripts/generate-pg-trusted-extensions.js --check      # no source: prints "not checked", exits 0
 *   node scripts/generate-pg-trusted-extensions.js --fetch      # network, rate limited
 *
 * The tags this file was generated from are pinned in TAGS below and recorded
 * in the output; the rule imports the result through src/core/pg-privileges.js.
 */

const fs = require('fs');
const path = require('path');

const TAGS = { 16: 'REL_16_10', 17: 'REL_17_6' };
const OUT = path.join(__dirname, '..', 'src', 'core', 'pg-trusted-extensions.json');
const SOURCE_DIRS = ['contrib', 'src/pl'];
const API = 'https://api.github.com/repos/postgres/postgres/contents';

const parseControl = (text) => ({ trusted: /^\s*trusted\s*=\s*(true|on|yes|1)\b/mi.test(text) });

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

async function getJson(url) {
  const r = await fetch(url, { headers: { 'user-agent': 'gatetest-generator' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}${r.status === 403 ? ' (GitHub rate limit)' : ''}`);
  return r.json();
}

async function fromNetwork(tag) {
  const found = [];
  for (const dir of SOURCE_DIRS) {
    for (const e of (await getJson(`${API}/${dir}?ref=${tag}`)).filter((x) => x.type === 'dir')) {
      for (const f of (await getJson(`${API}/${e.path}?ref=${tag}`)).filter((x) => x.name.endsWith('.control'))) {
        const r = await fetch(`https://raw.githubusercontent.com/postgres/postgres/${tag}/${f.path}`);
        if (r.ok) found.push({ name: f.name.replace(/\.control$/, ''), ...parseControl(await r.text()) });
      }
    }
  }
  return found;
}

function build(byMajor) {
  const versions = {};
  for (const [major, found] of Object.entries(byMajor)) {
    const trusted = found.filter((e) => e.trusted).map((e) => e.name).sort();
    if (found.length < 20 || trusted.length < 10) throw new Error(`implausible PG ${major}: ${found.length} controls, ${trusted.length} trusted`);
    versions[major] = {
      tag: TAGS[major],
      source: `https://github.com/postgres/postgres/tree/${TAGS[major]} (contrib/*/*.control and src/pl/*/*.control, key "trusted")`,
      trusted,
      bundledNotTrusted: found.filter((e) => !e.trusted).map((e) => e.name).sort(),
    };
  }
  return `${JSON.stringify({
    generatedBy: 'scripts/generate-pg-trusted-extensions.js',
    note: 'Bundled extensions only, keyed by PostgreSQL major. Third-party extensions (pgvector, postgis, pg_cron, timescaledb) are never trusted. An extension in a major\'s bundledNotTrusted is bundled in that major but not trusted there; absence from a major means it does not exist there (e.g. old_snapshot was removed in 17).',
    versions,
  }, null, 2)}\n`;
}

function sourcesFromArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] !== '--from') continue;
    const m = /^(\d+)=(.+)$/.exec(argv[i + 1] || '');
    if (!m || !TAGS[m[1]]) throw new Error(`--from wants MAJOR=DIR with MAJOR one of ${Object.keys(TAGS).join(', ')}`);
    out[m[1]] = fromDir(m[2]);
  }
  return out;
}

async function main() {
  const argv = process.argv.slice(2);
  const check = argv.includes('--check');
  let byMajor = sourcesFromArgs(argv);
  if (argv.includes('--fetch')) {
    try {
      byMajor = {};
      for (const major of Object.keys(TAGS)) byMajor[major] = await fromNetwork(TAGS[major]);
    } catch (e) {
      process.stdout.write(`not checked: ${e.message}\n`);
      process.exit(check ? 0 : 1);
    }
  }
  if (Object.keys(byMajor).length !== Object.keys(TAGS).length) {
    process.stdout.write(`not checked: no PostgreSQL source for every major (${Object.keys(TAGS).join(', ')}); pass --from MAJOR=DIR for each\n`);
    process.exit(check ? 0 : 2);
  }
  const text = build(byMajor);
  if (check) {
    const cur = fs.existsSync(OUT) ? fs.readFileSync(OUT, 'utf-8') : '';
    if (cur !== text) { process.stderr.write('pg-trusted-extensions.json is stale\n'); process.exit(1); }
    process.stdout.write('pg-trusted-extensions.json is current\n');
    return;
  }
  fs.writeFileSync(OUT, text);
  process.stdout.write(`wrote ${path.relative(process.cwd(), OUT)}\n`);
}

main().catch((e) => { process.stderr.write(`${e.message}\n`); process.exit(1); });
