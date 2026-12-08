#!/usr/bin/env node
/**
 * Global Statute-Watch CLI.
 *
 * Checks official free government legislation APIs/feeds (New Zealand PCO,
 * UK legislation.gov.uk, EUR-Lex, Australia, US) against the committed baseline
 * in `docs/ops/statute-watch-baseline.json` and reports changes with three-state
 * honesty (UNCHANGED / CHANGED / NOT CHECKED).
 *
 * Usage:
 *   node scripts/ops/statute-watch.mjs                      # human report
 *   node scripts/ops/statute-watch.mjs --json               # JSON output
 *   node scripts/ops/statute-watch.mjs --jurisdiction=NZ    # filter one country
 *   node scripts/ops/statute-watch.mjs --write-baseline     # record current fingerprints
 */

import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STATUTE_WATCH_LIST, parseStatuteFeedResponse, evaluateStatuteStatus } = require('./statute-watch-core.js');

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const BASELINE_PATH = path.join(ROOT, 'docs', 'ops', 'statute-watch-baseline.json');
const TIMEOUT_MS = 10000;

function parseArgs(argv) {
  const opts = { json: false, jurisdiction: null, writeBaseline: false };
  for (const a of argv) {
    if (a === '--json') opts.json = true;
    else if (a === '--write-baseline') opts.writeBaseline = true;
    else if (a.startsWith('--jurisdiction=')) opts.jurisdiction = a.slice(15).toUpperCase();
  }
  return opts;
}

async function probeStatute(statute) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const headers = { 'user-agent': 'GateTest-StatuteWatch/1.0 (legal-compliance-monitor)' };
    if (statute.jurisdiction === 'EU') {
      headers.accept = 'application/rdf+xml, application/xml;q=0.9';
    }
    if (statute.jurisdiction === 'NZ' && process.env.PCO_LEGISLATION_API_KEY) {
      headers['x-api-key'] = process.env.PCO_LEGISLATION_API_KEY;
    }
    const res = await fetch(statute.feedUrl, { signal: controller.signal, headers, redirect: 'follow' });
    if (!res.ok) return { ok: false, reason: `http_${res.status}` };
    const body = await res.text();
    const hdrObj = {};
    res.headers.forEach((v, k) => { hdrObj[k] = v; });
    return parseStatuteFeedResponse(body, hdrObj, statute.format);
  } catch (err) {
    return { ok: false, reason: err && err.name === 'AbortError' ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const baseline = fs.existsSync(BASELINE_PATH)
    ? JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'))
    : { updatedAt: null, statutes: {} };
  const targets = opts.jurisdiction
    ? STATUTE_WATCH_LIST.filter((s) => s.jurisdiction === opts.jurisdiction)
    : STATUTE_WATCH_LIST;

  const results = [];
  for (const statute of targets) {
    const probe = await probeStatute(statute);
    if (opts.writeBaseline && probe.ok) {
      baseline.statutes[statute.id] = {
        jurisdiction: statute.jurisdiction,
        title: statute.title,
        fingerprint: probe.fingerprint,
        revisionDate: probe.revisionDate || probe.lastModified || null,
        checkedAt: new Date().toISOString(),
      };
    }
    results.push(evaluateStatuteStatus(statute, probe, baseline.statutes[statute.id]));
  }

  if (opts.writeBaseline) {
    baseline.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(BASELINE_PATH), { recursive: true });
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
  }

  const summary = {
    checkedAt: new Date().toISOString(),
    total: results.length,
    unchanged: results.filter((r) => r.status === 'UNCHANGED').length,
    changed: results.filter((r) => r.status === 'CHANGED').length,
    notChecked: results.filter((r) => r.status === 'NOT CHECKED').length,
    results,
  };

  if (opts.json) {
    process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
  } else {
    for (const r of results) {
      const detail = r.status === 'NOT CHECKED' ? ` (${r.reason})` : (r.revisionDate ? ` [${r.revisionDate}]` : '');
      process.stdout.write(`[${r.status.padEnd(11)}] ${r.jurisdiction} ${r.id}: ${r.title}${detail}\n`);
    }
    process.stdout.write(`\nSummary: ${summary.unchanged} unchanged, ${summary.changed} changed, ${summary.notChecked} NOT CHECKED (total ${summary.total})\n`);
  }
  if (summary.changed > 0) process.exitCode = 2;
}

main();
