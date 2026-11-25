#!/usr/bin/env node
'use strict';
/**
 * Generates website/app/data/site-inventory.json, the medic's map of the site
 * (ADR-028 section 2.1): every page, API route and systemd unit, derived from
 * the tree, each with an explicit probe class from
 * scripts/ops/site-inventory-overrides.json. Deterministic: no timestamp.
 *
 *   node scripts/ops/generate-site-inventory.js           write the file
 *   node scripts/ops/generate-site-inventory.js --check   exit 1 when the file
 *                                                         or a class is wrong
 *
 * Default-deny: a page, route or override naming something the tree does not
 * have is a problem; so is a route with no class. The legality rules live in
 * website/app/lib/medic/inventory.js (one definition, shared with the test).
 */

const fs = require('node:fs');
const path = require('node:path');
const inv = require('../../website/app/lib/medic/inventory');

const ROOT = path.resolve(__dirname, '..', '..');
const APP = 'website/app';
const OUT = 'website/app/data/site-inventory.json';
const OVERRIDES = 'scripts/ops/site-inventory-overrides.json';
const UNIT_DIRS = ['scripts/deploy/systemd', 'infra/systemd'];
const PUBLIC_PAGE_STATUS = [200];
const GATED_PAGE_STATUS = [200, 301, 302, 303, 307, 308, 401, 403];
const METHOD_RE = /export\s+(?:async\s+)?function\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b|export\s+const\s+(GET|POST|PUT|PATCH|DELETE|HEAD|OPTIONS)\b/g;

function walk(dir, name, acc = []) {
  for (const d of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
    if (d.name === 'node_modules' || d.name === '.next') continue;
    const rel = `${dir}/${d.name}`;
    if (d.isDirectory()) walk(rel, name, acc);
    else if (d.name === name) acc.push(rel);
  }
  return acc;
}

/** website/app/api/x/[id]/route.ts -> /api/x/[id]; route groups (g) vanish. */
function urlPath(file, leaf) {
  const rel = file.slice(APP.length + 1, -(leaf.length + 1));
  const segs = rel.split('/').filter((s) => s && !/^\(.*\)$/.test(s));
  return `/${segs.join('/')}`;
}

const isDynamic = (p) => /\[/.test(p);
const placeholder = (p) => p.replace(/\[\.\.\.[^\]]+\]|\[[^\]]+\]/g, 'medic-probe');

function methodsOf(src) {
  const found = new Set();
  for (const m of src.matchAll(METHOD_RE)) found.add(m[1] || m[2]);
  return [...found].sort();
}

function pageEntry(file, ov) {
  const p = urlPath(file, 'page.tsx');
  const base = { id: `page:${p}`, kind: 'page', path: p, source: file, expected: 'working', dependsOn: [], repairs: [] };
  const declared = ov.pages.declared[p];
  if (declared) return { ...base, probe: 'declared', reason: declared };
  const sample = ov.pages.samples[p];
  if (isDynamic(p) && !sample) return { ...base, probe: 'declared', reason: 'dynamic segment with no sample' };
  const flagged = ov.pages.flagged[p];
  if (flagged) {
    return { ...base, probe: 'page', request: p, expect: GATED_PAGE_STATUS, gate: { env: flagged.env, source: flagged.source }, expectGateOff: flagged.offStatus };
  }
  const gated = ov.pages.gatedPrefixes.some((g) => p === g || p.startsWith(`${g}/`));
  return { ...base, probe: 'page', request: sample ? sample.path : p, expect: gated ? GATED_PAGE_STATUS : PUBLIC_PAGE_STATUS };
}

function routeEntry(file, ov) {
  const p = urlPath(file, 'route.ts');
  const src = fs.readFileSync(path.join(ROOT, file), 'utf8');
  const base = { id: `route:${p}`, kind: 'route', path: p, source: file, methods: methodsOf(src), expected: 'working', dependsOn: [], repairs: [] };
  const o = ov.routes[p];
  if (!o) return base;
  const out = { ...base, probe: o.probe };
  if (o.probe === 'declared') out.reason = o.reason;
  if (o.probe === 'read') { out.request = o.request || p; out.expect = o.expect; if (o.jsonKey) out.jsonKey = o.jsonKey; }
  if (o.probe === 'mount') { out.request = placeholder(p); out.expect = o.expect || inv.REFUSAL_STATUSES; }
  return out;
}

function unitEntries() {
  const seen = new Map();
  for (const dir of UNIT_DIRS) {
    if (!fs.existsSync(path.join(ROOT, dir))) continue;
    for (const f of fs.readdirSync(path.join(ROOT, dir)).sort()) {
      if (/\.(service|timer|socket)$/.test(f) && !seen.has(f)) seen.set(f, `${dir}/${f}`);
    }
  }
  return [...seen].map(([name, source]) => ({
    id: `unit:${name}`, kind: name.endsWith('.timer') ? 'timer' : 'unit', path: name, source, probe: 'unit',
    expected: 'working', dependsOn: [], repairs: [],
  }));
}

function build() {
  const ov = JSON.parse(fs.readFileSync(path.join(ROOT, OVERRIDES), 'utf8'));
  const pages = walk(APP, 'page.tsx').sort().map((f) => pageEntry(f, ov));
  const routes = walk(APP, 'route.ts').sort().map((f) => routeEntry(f, ov));
  for (const [id, state] of Object.entries(ov.expected || {})) {
    const hit = [...pages, ...routes].find((e) => e.id === id);
    if (hit) hit.expected = state;
  }
  return { entries: [...pages, ...routes, ...unitEntries()], ov };
}

/** One entry per line keeps the file reviewable. */
function render(entries) {
  return `{"version":1,"entries":[\n${entries.map((e) => JSON.stringify(e)).join(',\n')}\n]}\n`;
}

/** Overrides naming a path the tree no longer has. */
function staleOverrides(entries, ov) {
  const ids = new Set(entries.map((e) => e.path));
  const names = [...Object.keys(ov.routes), ...Object.keys(ov.pages.declared), ...Object.keys(ov.pages.samples), ...Object.keys(ov.pages.flagged)];
  return names.filter((n) => !ids.has(n)).map((n) => `override names ${n}, which is not in the tree`);
}

function problems(entries, ov) {
  const readSource = (e) => (e.kind === 'route' ? fs.readFileSync(path.join(ROOT, e.source), 'utf8') : undefined);
  return [...inv.inventoryProblems(entries, readSource), ...staleOverrides(entries, ov)];
}

function main(argv) {
  const { entries, ov } = build();
  const bad = problems(entries, ov);
  const text = render(entries);
  if (argv.includes('--check')) {
    const onDisk = fs.existsSync(path.join(ROOT, OUT)) ? fs.readFileSync(path.join(ROOT, OUT), 'utf8') : '';
    if (onDisk !== text) bad.push(`${OUT} is stale: run node scripts/ops/generate-site-inventory.js`);
    process.stdout.write(bad.length ? `${bad.join('\n')}\n` : `site inventory ok: ${entries.length} entries\n`);
    return bad.length ? 1 : 0;
  }
  if (bad.length) { process.stderr.write(`${bad.join('\n')}\n`); return 1; }
  fs.writeFileSync(path.join(ROOT, OUT), text);
  process.stdout.write(`wrote ${OUT}: ${entries.length} entries\n`);
  return 0;
}

if (require.main === module) process.exitCode = main(process.argv.slice(2));

module.exports = { build, render, problems, staleOverrides, urlPath, methodsOf, OUT, OVERRIDES };
