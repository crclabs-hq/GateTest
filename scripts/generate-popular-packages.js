#!/usr/bin/env node
/**
 * generate-popular-packages.js - regenerate src/core/supply-chain/popular-packages.json
 * (Doctrine 7: generated over typed).
 *
 * The typosquat check compares a declared dependency name with the names people
 * actually install. That list is DATA fetched here, never at scan time:
 *   npm  - the `download-counts` npm package (npm's own monthly download totals,
 *          published as counts.json by the nice-registry project; the version
 *          carries the snapshot date, e.g. 2.20260901.0 = 2026-09-01). Top N.
 *   PyPI - https://hugovk.github.io/top-pypi-packages/ (`last_update` recorded). Top N.
 * No API key is needed for either.
 *
 * Usage: node scripts/generate-popular-packages.js [--npm-top 5000] [--pypi-top 3000]
 *        [--counts <local counts.json>] [--pypi <local json>]   (offline reruns)
 */
'use strict';

const fs = require('fs');
const path = require('path');

const OUT = path.join(__dirname, '..', 'src', 'core', 'supply-chain', 'popular-packages.json');
const NPM_META = 'https://registry.npmjs.org/download-counts/latest';
const PYPI_URL = 'https://hugovk.github.io/top-pypi-packages/top-pypi-packages.min.json';

function arg(name, dflt) {
  const i = process.argv.indexOf(name);
  return i === -1 ? dflt : process.argv[i + 1];
}

async function getJson(url) {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`${url} -> HTTP ${res.status}`);
  return res.json();
}

function topN(entries, n) {
  return entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, n).map((e) => e[0]);
}

async function main() {
  const npmTop = Number(arg('--npm-top', 5000));
  const pypiTop = Number(arg('--pypi-top', 3000));
  const countsFile = arg('--counts', null);
  const pypiFile = arg('--pypi', null);

  const meta = await getJson(NPM_META);
  const version = meta.version;
  const countsUrl = `https://unpkg.com/download-counts@${version}/counts.json`;
  const counts = countsFile ? JSON.parse(fs.readFileSync(countsFile, 'utf-8')) : await getJson(countsUrl);
  const pypi = pypiFile ? JSON.parse(fs.readFileSync(pypiFile, 'utf-8')) : await getJson(PYPI_URL);

  const npm = topN(Object.entries(counts), npmTop);
  const pypiNames = pypi.rows.slice(0, pypiTop).map((r) => String(r.project).toLowerCase());
  const dateMatch = /\.(\d{4})(\d{2})(\d{2})\./.exec(version);

  const out = {
    generatedBy: 'scripts/generate-popular-packages.js',
    generatedOn: new Date().toISOString().slice(0, 10),
    sources: {
      npm: { package: 'download-counts', version, asOf: dateMatch ? `${dateMatch[1]}-${dateMatch[2]}-${dateMatch[3]}` : null, url: countsUrl, kept: npm.length },
      pypi: { url: PYPI_URL, asOf: String(pypi.last_update).slice(0, 10), kept: pypiNames.length },
    },
    npm,
    pypi: pypiNames,
  };
  fs.writeFileSync(OUT, JSON.stringify(out) + '\n');
  process.stdout.write(`wrote ${path.relative(process.cwd(), OUT)}: ${npm.length} npm (${out.sources.npm.asOf}), ${pypiNames.length} pypi (${out.sources.pypi.asOf})\n`);
}

main().catch((e) => { process.stderr.write(`generate-popular-packages: ${e.message}\n`); process.exit(1); });
