'use strict';
/**
 * PCI DSS v4.0 payment-page script inventory (GT-D.14 part B).
 *   6.4.3  every script on the payment page: where it comes from, its hash,
 *          whether it carries an SRI integrity attribute.
 *   11.6.1 change detection: this inventory against a previous one.
 *
 * Fetching goes through the ONE guarded fetcher (guarded-fetch.js); a hosted
 * run refuses private/loopback addresses on every hop. Scripts added at
 * runtime need a browser; without one they are reported "not checked".
 */
const crypto = require('crypto');
const { guardedFetch } = require('./guarded-fetch');
const { guardBrowser } = require('./ssrf-guard');
const { launchBrowser } = require('./browser-launcher');
const { withPageTimeout, DEFAULT_PAGE_CALL_TIMEOUT_MS } = require('./playwright-stability');
const { registrableDomain } = require('../modules/estate-helpers');

const MAX_SCRIPTS = 200;
const MAX_BODY_BYTES = 5 * 1024 * 1024;
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function attrs(tag) {
  const out = {};
  const re = /([a-zA-Z_:][\w:.-]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  let m;
  while ((m = re.exec(tag)) !== null) out[m[1].toLowerCase()] = m[2] ?? m[3] ?? m[4] ?? '';
  return out;
}

/** Pure: the executable `<script>` elements of an HTML document, in order. */
function parseScripts(html) {
  const out = [];
  const re = /<script\b([^>]*)>([\s\S]*?)<\/script\s*>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    const a = attrs(m[1]);
    const type = (a.type || '').toLowerCase();
    if (type && !/javascript|ecmascript|module/.test(type)) continue; // json/template blocks run nothing
    out.push(a.src
      ? { src: a.src, integrity: a.integrity || null, crossorigin: a.crossorigin ?? null }
      : { src: null, text: m[2], integrity: null, crossorigin: null });
  }
  return out;
}

function scriptSrcDirective(csp) {
  const dirs = String(csp || '').split(';').map((d) => d.trim().split(/\s+/));
  const pick = (n) => dirs.find((d) => d[0].toLowerCase() === n);
  const d = pick('script-src') || pick('default-src');
  return d ? d.slice(1) : null;
}

/** Indicative only: does the page's CSP script source list admit this script? */
function cspCoverage(csp, entry, pageUrl) {
  if (!csp) return 'no-csp';
  const list = scriptSrcDirective(csp);
  if (!list) return 'csp-without-script-restriction';
  const l = list.map((t) => t.toLowerCase());
  if (entry.kind === 'inline') {
    if (l.some((t) => t.startsWith("'nonce-") || t.startsWith("'sha"))) return 'nonce-or-hash-policy';
    return l.includes("'unsafe-inline'") ? 'allowed-by-unsafe-inline' : 'blocked-by-policy';
  }
  if (l.includes('*')) return 'allowed';
  const u = new URL(entry.url);
  const ok = l.some((t) => {
    if (t === "'self'") return u.origin === new URL(pageUrl).origin;
    if (t === u.protocol) return true;
    const host = t.replace(/^https?:\/\//, '').replace(/\/.*$/, '').replace(/:\d+$/, '');
    if (!host || t.startsWith("'")) return false;
    return host.startsWith('*.') ? u.hostname.endsWith(host.slice(1)) : u.hostname === host;
  });
  return ok ? 'allowed' : 'not-listed';
}

/** Headless-browser capture of every script in the live DOM; `{ok:false, reason}` when it cannot run. */
async function captureRuntime(url, { hosted, playwright, timeoutMs = 20000 } = {}) {
  let pw = playwright;
  if (!pw) {
    try { pw = require('playwright'); } catch { return { ok: false, reason: 'no browser engine installed' }; } // error-ok — absence is reported as not checked
  }
  const effectiveTimeout = typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs > 0
    ? timeoutMs
    : DEFAULT_PAGE_CALL_TIMEOUT_MS;
  const deadlineMs = Date.now() + effectiveTimeout;
  let browser;
  try {
    browser = guardBrowser(await launchBrowser(pw.chromium, { headless: true }), hosted === true);
    const page = await browser.newPage();
    await page.goto(url, { waitUntil: 'networkidle', timeout: effectiveTimeout });
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) {
      return { ok: false, reason: `browser could not load the page: timed out after ${effectiveTimeout}ms` };
    }
    /* global document */
    const scripts = await withPageTimeout(
      () => page.evaluate(() => [...document.scripts].map((s) => ({
        src: s.src || null, text: s.src ? null : s.textContent, integrity: s.integrity || null, crossorigin: s.getAttribute('crossorigin'),
      }))),
      remainingMs,
      'pci-script-inventory:page.evaluate',
    );
    return { ok: true, scripts };
  } catch (err) {
    return { ok: false, reason: `browser could not load the page: ${err.message}` };
  } finally {
    if (browser) { try { await browser.close(); } catch { /* error-ok — closing a dead browser */ } }
  }
}

async function describeScript(s, finalUrl, site, csp, fopts, unchecked) {
  if (!s.src) {
    const e = { kind: 'inline', src: 'inline', url: null, origin: s.origin, sha256: sha(s.text || ''), bytes: Buffer.byteLength(s.text || ''), integrity: false, party: 'first', fetched: true };
    e.csp = cspCoverage(csp, e, finalUrl);
    return e;
  }
  let abs;
  try { abs = new URL(s.src, finalUrl); } catch { unchecked.push(`unparseable script src: ${s.src}`); return null; } // error-ok — recorded as not checked
  const e = {
    kind: 'external', src: abs.href, url: abs.href, origin: s.origin, sha256: null, bytes: null,
    integrity: Boolean(s.integrity), integrityValue: s.integrity || null, crossorigin: s.crossorigin,
    party: registrableDomain(abs.hostname.toLowerCase()) === site ? 'first' : 'third', fetched: false,
  };
  try {
    const r = await guardedFetch(abs.href, {}, fopts);
    const body = Buffer.from(await r.response.arrayBuffer());
    if (!r.response.ok) e.reason = `HTTP ${r.response.status}`;
    else if (body.length > MAX_BODY_BYTES) e.reason = 'larger than the 5 MB body cap';
    else { e.sha256 = crypto.createHash('sha256').update(body).digest('hex'); e.bytes = body.length; e.fetched = true; }
  } catch (err) { e.reason = err.message; }
  if (!e.fetched) unchecked.push(`script body not fetched (${e.reason}): ${e.src}`);
  e.csp = cspCoverage(csp, e, finalUrl);
  return e;
}

/**
 * Inventory the scripts of one page.
 * @param {string} pageUrl
 * @param {{hosted?:boolean, fetchImpl?:Function, dnsAdapter?:object, runtimeCapture?:Function, playwright?:object}} [opts]
 * @returns {Promise<object>} `{status:'inventoried'|'not_checked', ...}`
 */
async function inventoryPage(pageUrl, opts = {}) {
  const hosted = opts.hosted === true;
  const fopts = { allowPrivateNetwork: !hosted, fetchImpl: opts.fetchImpl, dnsAdapter: opts.dnsAdapter };
  const unchecked = [];
  const fail = (reason) => ({ status: 'not_checked', pageUrl, reason, scripts: [], notChecked: [] });
  let res;
  try {
    res = await guardedFetch(pageUrl, { headers: { accept: 'text/html' } }, fopts);
  } catch (err) {
    return fail(`payment page not fetched: ${err.message}`);
  }
  const finalUrl = res.url;
  if (!res.response.ok) return fail(`payment page answered HTTP ${res.response.status}`);
  const html = await res.response.text();
  const csp = res.response.headers.get('content-security-policy');
  const site = registrableDomain(new URL(finalUrl).hostname.toLowerCase());

  let found = parseScripts(html).map((s) => ({ ...s, origin: 'static' }));
  const capture = opts.runtimeCapture || ((u) => captureRuntime(u, { hosted, playwright: opts.playwright, ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}) }));
  const rt = await capture(finalUrl);
  if (rt && rt.ok) {
    const seen = new Set(found.map((s) => (s.src ? new URL(s.src, finalUrl).href : `inline:${sha(s.text)}`)));
    for (const s of rt.scripts) {
      const k = s.src ? s.src : `inline:${sha(s.text || '')}`;
      if (!seen.has(k)) { seen.add(k); found.push({ ...s, origin: 'runtime' }); }
    }
  } else {
    unchecked.push(`scripts added at runtime: ${rt && rt.reason ? rt.reason : 'not checked'}`);
  }
  if (found.length > MAX_SCRIPTS) {
    unchecked.push(`${found.length - MAX_SCRIPTS} scripts beyond the ${MAX_SCRIPTS} cap`);
    found = found.slice(0, MAX_SCRIPTS);
  }

  const scripts = [];
  for (const s of found) {
    const e = await describeScript(s, finalUrl, site, csp, fopts, unchecked);
    if (e) scripts.push(e);
  }
  const ext = scripts.filter((s) => s.kind === 'external');
  return {
    status: 'inventoried', pageUrl, finalUrl,
    csp: { present: Boolean(csp), scriptSrc: scriptSrcDirective(csp) },
    runtimeCapture: rt && rt.ok ? 'checked' : 'not_checked',
    scripts,
    summary: {
      total: scripts.length, external: ext.length, inline: scripts.length - ext.length,
      thirdParty: scripts.filter((s) => s.party === 'third').length,
      withIntegrity: ext.filter((s) => s.integrity).length, withoutIntegrity: ext.filter((s) => !s.integrity).length,
    },
    notChecked: unchecked,
  };
}

const keyOf = (s) => (s.kind === 'inline' ? `inline:${s.sha256}` : s.url);

/**
 * 11.6.1: compare against a previous inventory. No baseline is "not checked",
 * never "no changes". An inline script is identified by its hash, so an edited
 * inline script shows as one removed and one added.
 */
function diffInventories(current, baseline) {
  if (!baseline || !Array.isArray(baseline.scripts)) return { status: 'not_checked', reason: 'no baseline: change detection not checked' };
  if (baseline.pageUrl && baseline.pageUrl !== current.pageUrl) return { status: 'not_checked', reason: `baseline is for a different page (${baseline.pageUrl}): change detection not checked` };
  const prev = new Map(baseline.scripts.map((s) => [keyOf(s), s]));
  const cur = new Map(current.scripts.map((s) => [keyOf(s), s]));
  const added = [], removed = [], changed = [];
  for (const [k, s] of cur) {
    const p = prev.get(k);
    if (!p) added.push({ src: s.src, sha256: s.sha256 });
    else if (s.sha256 && p.sha256 && s.sha256 !== p.sha256) changed.push({ src: s.src, before: p.sha256, after: s.sha256 });
  }
  for (const [k, p] of prev) if (!cur.has(k)) removed.push({ src: p.src, sha256: p.sha256 });
  const n = added.length + removed.length + changed.length;
  return { status: n ? 'changes' : 'unchanged', added, removed, changed, baselineScripts: baseline.scripts.length };
}

module.exports = { inventoryPage, diffInventories, parseScripts, cspCoverage, captureRuntime };
