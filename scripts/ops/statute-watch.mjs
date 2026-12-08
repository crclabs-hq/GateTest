#!/usr/bin/env node
/**
 * Global Statute-Watch CLI (NZ, UK, EU, AU, US).
 * Exit: 0 = all UNCHANGED/BASELINED, 1 = error/NOT CHECKED, 2 = CHANGED.
 * --write-baseline compares against the previous baseline BEFORE recording the
 * new fingerprint, so real drift is still reported as CHANGED (exit 2).
 */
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

const MAX_REDIRECTS = 5;

/**
 * Resolve one redirect hop. Hops must stay on the official feed host; a
 * same-host http:// Location (EU Cellar answers its HTTPS URL with a 303 to
 * plain http://) is upgraded to https:// so nothing is ever read in plaintext.
 */
export function nextHopUrl(feed, currentUrl, location) {
  if (typeof location !== 'string' || location.trim().length === 0) return { ok: false, reason: 'redirect_without_location' };
  let next;
  try { next = new URL(location, currentUrl); } catch { return { ok: false, reason: 'invalid_redirect_location' }; }
  if (next.hostname !== feed.hostname) return { ok: false, reason: 'redirect_offhost' };
  if (next.protocol === 'http:') next.protocol = 'https:';
  if (next.protocol !== 'https:' || (next.port && next.port !== '443')) return { ok: false, reason: 'redirect_offhost' };
  return { ok: true, url: next.href };
}

export async function probeStatute(statute, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  let bodyRead;
  const hdrObj = {};
  try {
    const feed = new URL(statute.feedUrl);
    if (feed.protocol !== 'https:') return { ok: false, reason: 'insecure_feed_url' };
    const headers = { 'user-agent': 'GateTest-StatuteWatch/1.0 (legal-compliance-monitor)' };
    if (statute.jurisdiction === 'EU') headers.accept = 'application/xml;notice=object, application/rdf+xml;q=0.9';
    // Redirects are walked by hand so every hop is pinned to the official host over HTTPS.
    let currentUrl = feed.href;
    let res;
    for (let hop = 0; ; hop += 1) {
      res = await fetchImpl(currentUrl, { signal: controller.signal, headers, redirect: 'manual' });
      if (!(res.status >= 300 && res.status < 400)) break;
      await cancelBody(res);
      if (hop >= MAX_REDIRECTS) return { ok: false, reason: 'too_many_redirects' };
      const next = nextHopUrl(feed, currentUrl, res.headers && res.headers.get('location'));
      if (!next.ok) return next;
      currentUrl = next.url;
    }
    if (res.status !== 200) { await cancelBody(res); return { ok: false, reason: `http_${res.status}` }; }
    res.headers.forEach((v, k) => { hdrObj[k] = v; });
    bodyRead = await readBoundedText(res);
  } catch (err) {
    if (err && err.name === 'AbortError') return { ok: false, reason: 'timeout' };
    const code = err && ((err.cause && err.cause.code) || err.code);
    return { ok: false, reason: code ? `network_error:${code}` : 'network_error' };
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
    // Always judge against the PREVIOUS baseline entry first, so a re-baseline
    // run still surfaces real drift (CHANGED, old + new fingerprints, exit 2).
    const previous = baseline.statutes[statute.id];
    let result = evaluateStatuteStatus(statute, probe, previous);
    if (opts.writeBaseline && probe.ok) {
      updatedCount += 1;
      baseline.statutes[statute.id] = {
        jurisdiction: statute.jurisdiction, title: statute.title,
        fingerprint: probe.fingerprint, revisionDate: probe.revisionDate, checkedAt: new Date().toISOString(),
      };
      if (result.status === 'NOT CHECKED' && result.reason === 'no_baseline_recorded') {
        result = { ...result, status: 'BASELINED', reason: 'first_baseline_recorded', revisionDate: probe.revisionDate };
      }
    }
    results.push(result);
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
    baselined: results.filter((r) => r.status === 'BASELINED').length,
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
        let detail = r.status === 'NOT CHECKED' ? ` (${r.reason})` : ` [${r.revisionDate}]`;
        if (r.status === 'CHANGED') detail += ` fingerprint ${r.baselineFingerprint} -> ${r.observedFingerprint}`;
        process.stdout.write(`[${r.status.padEnd(11)}] ${r.jurisdiction} ${r.id}: ${r.title}${r.official ? '' : ' (unofficial source)'}${detail}\n`);
      }
      process.stdout.write(`\nSummary: ${summary.unchanged} unchanged, ${summary.changed} changed, ${summary.baselined} baselined, ${summary.notChecked} NOT CHECKED (total ${summary.total})\n`);
    }
    process.exitCode = exitCode;
  }).catch((err) => {
    process.stderr.write(`statute-watch error: ${err && err.message ? err.message : String(err)}\n`);
    process.exitCode = 1;
  });
}
