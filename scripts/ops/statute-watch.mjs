#!/usr/bin/env node
/** Global Statute-Watch CLI (NZ, UK, EU, AU, US). Exit: 0=all UNCHANGED, 1=error/NOT CHECKED, 2=CHANGED. */
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const { STATUTE_WATCH_LIST, KNOWN_JURISDICTIONS, parseStatuteFeedResponse, evaluateStatuteStatus } = require('./statute-watch-core.js');
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const DEFAULT_BASELINE_PATH = path.join(ROOT, 'docs', 'ops', 'statute-watch-baseline.json');
const TIMEOUT_MS = 15000;
const MAX_BODY_BYTES = 4 * 1024 * 1024;

export function parseArgs(argv) {
  const opts = { json: false, jurisdiction: null, writeBaseline: false };
  for (const a of argv) {
    if (a === '--json') opts.json = true;
    else if (a === '--write-baseline') opts.writeBaseline = true;
    else if (a.startsWith('--jurisdiction=')) {
      const code = a.slice(15).trim().toUpperCase();
      if (!code || !KNOWN_JURISDICTIONS.has(code)) throw new Error(`Unknown jurisdiction "${code}" (expected: ${[...KNOWN_JURISDICTIONS].join(', ')})`);
      opts.jurisdiction = code;
    } else {
      throw new Error(`Unknown CLI argument "${a}"`);
    }
  }
  return opts;
}

async function cancelBody(res) {
  if (res && res.body && typeof res.body.cancel === 'function') await res.body.cancel().catch(() => undefined);
}

export async function readBoundedText(res, maxBytes = MAX_BODY_BYTES) {
  const contentLen = Number(res.headers.get('content-length'));
  if (Number.isFinite(contentLen) && contentLen > maxBytes) { await cancelBody(res); return { ok: false, reason: 'response_too_large' }; }
  const reader = res.body && typeof res.body.getReader === 'function' ? res.body.getReader() : null;
  if (!reader) {
    const txt = await res.text();
    return Buffer.byteLength(txt, 'utf8') > maxBytes ? { ok: false, reason: 'response_too_large' } : { ok: true, text: txt };
  }
  const chunks = [];
  let total = 0;
  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > maxBytes) { await reader.cancel(); return { ok: false, reason: 'response_too_large' }; }
    chunks.push(Buffer.from(value));
  }
  return { ok: true, text: Buffer.concat(chunks).toString('utf8') };
}

export async function probeStatute(statute, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let bodyRead;
  const hdrObj = {};
  try {
    const urlObj = new URL(statute.feedUrl);
    const headers = { 'user-agent': 'GateTest-StatuteWatch/1.0 (legal-compliance-monitor)' };
    if (statute.jurisdiction === 'EU') headers.accept = 'application/xml;notice=object, application/rdf+xml;q=0.9';
    const sendPcoKey = urlObj.protocol === 'https:' && urlObj.hostname === 'api.legislation.govt.nz' && Boolean(process.env.PCO_LEGISLATION_API_KEY);
    if (sendPcoKey) headers['x-api-key'] = process.env.PCO_LEGISLATION_API_KEY;
    const res = await fetchImpl(statute.feedUrl, { signal: controller.signal, headers, redirect: sendPcoKey ? 'manual' : 'follow' });
    if (res.status !== 200) { await cancelBody(res); return { ok: false, reason: `http_${res.status}` }; }
    res.headers.forEach((v, k) => { hdrObj[k] = v; });
    bodyRead = await readBoundedText(res);
  } catch (err) {
    return { ok: false, reason: err && err.name === 'AbortError' ? 'timeout' : 'network_error' };
  } finally {
    clearTimeout(timer);
  }
  if (!bodyRead.ok) return bodyRead;
  return parseStatuteFeedResponse(bodyRead.text, hdrObj, statute.format);
}

export async function runWatch(argv, { fetchImpl = fetch, baselinePath = DEFAULT_BASELINE_PATH, timeoutMs = TIMEOUT_MS } = {}) {
  const opts = parseArgs(argv);
  let baseline = { updatedAt: null, statutes: {} };
  if (fs.existsSync(baselinePath)) {
    const parsed = JSON.parse(fs.readFileSync(baselinePath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.statutes || typeof parsed.statutes !== 'object' || Array.isArray(parsed.statutes)) {
      throw new Error(`Malformed baseline file at ${baselinePath}`);
    }
    baseline = parsed;
  }
  const targets = opts.jurisdiction ? STATUTE_WATCH_LIST.filter((s) => s.jurisdiction === opts.jurisdiction) : STATUTE_WATCH_LIST;
  const results = [];
  let updatedCount = 0;
  for (const statute of targets) {
    const probe = await probeStatute(statute, { fetchImpl, timeoutMs });
    if (opts.writeBaseline && probe.ok) {
      updatedCount += 1;
      baseline.statutes[statute.id] = {
        jurisdiction: statute.jurisdiction, title: statute.title,
        fingerprint: probe.fingerprint, revisionDate: probe.revisionDate, checkedAt: new Date().toISOString(),
      };
    }
    results.push(evaluateStatuteStatus(statute, probe, baseline.statutes[statute.id]));
  }
  if (opts.writeBaseline && updatedCount > 0) {
    baseline.updatedAt = new Date().toISOString();
    fs.mkdirSync(path.dirname(baselinePath), { recursive: true });
    fs.writeFileSync(baselinePath, JSON.stringify(baseline, null, 2) + '\n', 'utf8');
  }
  const summary = {
    checkedAt: new Date().toISOString(), total: results.length,
    unchanged: results.filter((r) => r.status === 'UNCHANGED').length,
    changed: results.filter((r) => r.status === 'CHANGED').length,
    notChecked: results.filter((r) => r.status === 'NOT CHECKED').length,
    results,
  };
  const exitCode = summary.changed > 0 ? 2 : (summary.notChecked > 0 || summary.total === 0 ? 1 : 0);
  return { opts, summary, exitCode };
}

const isDirectRun = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isDirectRun) {
  runWatch(process.argv.slice(2)).then(({ opts, summary, exitCode }) => {
    if (opts.json) process.stdout.write(JSON.stringify(summary, null, 2) + '\n');
    else {
      for (const r of summary.results) {
        const detail = r.status === 'NOT CHECKED' ? ` (${r.reason})` : ` [${r.revisionDate}]`;
        process.stdout.write(`[${r.status.padEnd(11)}] ${r.jurisdiction} ${r.id}: ${r.title}${detail}\n`);
      }
      process.stdout.write(`\nSummary: ${summary.unchanged} unchanged, ${summary.changed} changed, ${summary.notChecked} NOT CHECKED (total ${summary.total})\n`);
    }
    process.exitCode = exitCode;
  }).catch((err) => {
    process.stderr.write(`statute-watch error: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
