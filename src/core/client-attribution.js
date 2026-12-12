'use strict';
/**
 * Pure per-client scan and spend attribution helpers (GT-C.23).
 * Zero Node builtins, zero Stripe imports, integer-cent math only,
 * multi-currency honesty (never sums distinct currencies), formula-safe CSV,
 * and XSS-safe branded HTML report formatting.
 */

const INT_RE = /^\d+$/;
const DEC_RE = /^(\d+)(?:\.(\d+))?$/;
const CURRENCY_RE = /^[a-z]{3}$/;
const HTTPS_LOGO_RE = /^https:\/\/[^\s"'<>]+$/;
const FORMULA_TRIGGER_RE = /^[ \t\r]*[=+\-@]|^[\t\r]/;
const CSV_QUOTE_RE = /[",\r\n]/;
const MAX_LOGO_LENGTH = 500;
const cmpStr = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));

function parseNonNegInt(raw) {
  if (typeof raw === 'number') return Number.isSafeInteger(raw) && raw >= 0 ? raw : 0;
  if (typeof raw === 'bigint') { const n = Number(raw); return Number.isSafeInteger(n) && n >= 0 ? n : 0; }
  if (typeof raw === 'string' && INT_RE.test(raw.trim())) { const n = Number(raw.trim()); return Number.isSafeInteger(n) && n >= 0 ? n : 0; }
  return 0;
}

/** Exact decimal dollar amount -> integer cents without float multiplication. */
function parseDecimalToCents(raw) {
  if (raw === null || raw === undefined || raw === '') return 0;
  const s = typeof raw === 'number' ? (Number.isFinite(raw) && raw >= 0 ? String(raw) : '') : String(raw).trim();
  const m = DEC_RE.exec(s);
  if (!m || !Number.isSafeInteger(Number(m[1]))) return 0;
  const frac = m[2] || '';
  const total = Number(m[1]) * 100 + Number((frac + '00').slice(0, 2)) + (frac.length > 2 && frac.charCodeAt(2) >= 53 ? 1 : 0);
  return Number.isSafeInteger(total) && total >= 0 ? total : 0;
}

function normalizeCurrency(raw, fallback = 'usd') {
  if (raw === null || raw === undefined || raw === '') return fallback;
  const s = String(raw).trim().toLowerCase();
  return !s ? fallback : (CURRENCY_RE.test(s) ? s : 'unknown');
}

function formatCents(cents, currency = 'usd') {
  const safe = parseNonNegInt(cents);
  const code = String(currency || 'usd').trim().toUpperCase() || 'USD';
  return `${code} ${Math.floor(safe / 100)}.${String(safe % 100).padStart(2, '0')}`;
}

function formatTotalsByCurrency(totalsByCurrency) {
  const entries = Object.entries(totalsByCurrency || []).filter(([, v]) => parseNonNegInt(v) > 0).sort(([a], [b]) => cmpStr(a, b));
  return entries.length === 0 ? 'None' : entries.map(([code, cents]) => formatCents(cents, code)).join(' + ');
}

const escapeHtml = (v) => String(v ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
const escapeMdText = (v) => String(v ?? '').replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');
const isSafeHttpsLogoUrl = (url) => typeof url === 'string' && url.length <= MAX_LOGO_LENGTH && HTTPS_LOGO_RE.test(url);

function csvCell(value) {
  const raw = String(value ?? '');
  const safe = FORMULA_TRIGGER_RE.test(raw) ? `'${raw}` : raw;
  return CSV_QUOTE_RE.test(safe) || safe !== raw ? `"${safe.replace(/"/g, '""')}"` : safe;
}

function summarizeCurrencyTotals(totalsMap) {
  const keys = [...totalsMap.keys()].filter((k) => parseNonNegInt(totalsMap.get(k)) > 0).sort(cmpStr);
  const totalsByCurrency = {};
  for (const k of keys) totalsByCurrency[k] = parseNonNegInt(totalsMap.get(k));
  if (keys.length === 0) return { totalsByCurrency, multiCurrency: false, currency: null, totalCents: 0 };
  if (keys.length === 1) return { totalsByCurrency, multiCurrency: false, currency: keys[0], totalCents: totalsByCurrency[keys[0]] };
  return { totalsByCurrency, multiCurrency: true, currency: null, totalCents: null };
}

const addCurrencyCents = (map, currency, cents) => { if (cents > 0) map.set(currency, (map.get(currency) || 0) + cents); };
const createBucket = () => ({ scans: 0, paidScans: 0, freeScans: 0, unbilledScans: 0, totals: new Map(), tiers: new Map() });

function normalizeScanRow(row) {
  const r = row && typeof row === 'object' ? row : {};
  const tier = String(r.tier || 'unknown').trim().toLowerCase() || 'unknown';
  const status = String(r.status || '').trim().toLowerCase();
  const isCompleted = status === 'completed';
  const count = r.n !== undefined && r.n !== null ? parseNonNegInt(r.n) : 1;
  const currency = normalizeCurrency(r.currency, 'usd');
  let paidCount = 0;
  let paidCents = 0;
  if (isCompleted && count > 0) {
    if (r.paid_n !== undefined || r.paid_cents !== undefined) {
      paidCount = Math.min(count, parseNonNegInt(r.paid_n));
      paidCents = paidCount > 0 ? parseNonNegInt(r.paid_cents) : 0;
      if (paidCents === 0) paidCount = 0;
    } else {
      const unitCents = r.amountCents !== undefined && r.amountCents !== null
        ? parseNonNegInt(r.amountCents)
        : (r.amount_cents !== undefined && r.amount_cents !== null ? parseNonNegInt(r.amount_cents) : parseDecimalToCents(r.tier_price_usd));
      if (unitCents > 0) { paidCount = count; paidCents = unitCents * count; }
    }
  }
  return { tier, status, count, paidCount, freeCount: isCompleted ? Math.max(0, count - paidCount) : 0, unbilledCount: isCompleted ? 0 : count, paidCents, currency };
}

function addEntryToBucket(bucket, entry) {
  bucket.scans += entry.count; bucket.paidScans += entry.paidCount; bucket.freeScans += entry.freeCount; bucket.unbilledScans += entry.unbilledCount;
  addCurrencyCents(bucket.totals, entry.currency, entry.paidCents);
  let tb = bucket.tiers.get(entry.tier);
  if (!tb) { tb = { tier: entry.tier, scans: 0, paidScans: 0, freeScans: 0, unbilledScans: 0, totals: new Map() }; bucket.tiers.set(entry.tier, tb); }
  tb.scans += entry.count; tb.paidScans += entry.paidCount; tb.freeScans += entry.freeCount; tb.unbilledScans += entry.unbilledCount;
  addCurrencyCents(tb.totals, entry.currency, entry.paidCents);
}

function mergeBucket(dst, src) {
  dst.scans += src.scans; dst.paidScans += src.paidScans; dst.freeScans += src.freeScans; dst.unbilledScans += src.unbilledScans;
  for (const [code, cents] of src.totals.entries()) addCurrencyCents(dst.totals, code, cents);
  for (const tb of src.tiers.values()) {
    let cur = dst.tiers.get(tb.tier);
    if (!cur) { cur = { tier: tb.tier, scans: 0, paidScans: 0, freeScans: 0, unbilledScans: 0, totals: new Map() }; dst.tiers.set(tb.tier, cur); }
    cur.scans += tb.scans; cur.paidScans += tb.paidScans; cur.freeScans += tb.freeScans; cur.unbilledScans += tb.unbilledScans;
    for (const [code, cents] of tb.totals.entries()) addCurrencyCents(cur.totals, code, cents);
  }
}

function finalizeBucket(bucket, repoList, repoBuckets) {
  const byTier = [...bucket.tiers.values()].sort((a, b) => cmpStr(a.tier, b.tier)).map((t) => ({
    tier: t.tier, scans: t.scans, paidScans: t.paidScans, freeScans: t.freeScans, unbilledScans: t.unbilledScans, ...summarizeCurrencyTotals(t.totals),
  }));
  const byRepo = repoList.map((repo) => {
    const rb = repoBuckets.get(repo);
    return rb
      ? { repo, scans: rb.scans, paidScans: rb.paidScans, freeScans: rb.freeScans, unbilledScans: rb.unbilledScans, ...summarizeCurrencyTotals(rb.totals) }
      : { repo, scans: 0, paidScans: 0, freeScans: 0, unbilledScans: 0, totalsByCurrency: {}, multiCurrency: false, currency: null, totalCents: 0 };
  });
  return { paidScans: bucket.paidScans, freeScans: bucket.freeScans, unbilledScans: bucket.unbilledScans, ...summarizeCurrencyTotals(bucket.totals), byTier, byRepo };
}

function aggregateClientAttribution({ clients = [], repos = [], scanRows = [], normalizeRepo }) {
  const norm = typeof normalizeRepo === 'function' ? normalizeRepo : (u) => String(u || '').trim().toLowerCase() || null;
  const repoBuckets = new Map();
  const rawUnnormalizedBuckets = new Map();
  for (const raw of scanRows) {
    const entry = normalizeScanRow(raw);
    if (entry.count === 0) continue;
    const key = norm(raw && raw.repo_url);
    const targetMap = key ? repoBuckets : rawUnnormalizedBuckets;
    const mapKey = key || String((raw && raw.repo_url) || '').trim() || '(unknown)';
    let bucket = targetMap.get(mapKey);
    if (!bucket) { bucket = createBucket(); targetMap.set(mapKey, bucket); }
    addEntryToBucket(bucket, entry);
  }
  const assignedRepos = new Set();
  const outClients = clients.map((c) => {
    const mine = repos.filter((r) => String(r.client_id) === String(c.id)).map((r) => r.repo);
    const agg = createBucket();
    for (const r of mine) { assignedRepos.add(r); const rb = repoBuckets.get(r); if (rb) mergeBucket(agg, rb); }
    return {
      id: String(c.id), name: c.name, logoUrl: c.logo_url !== undefined ? c.logo_url : (c.logoUrl ?? null),
      repos: mine, scans: agg.scans,
      repoScans: mine.map((r) => ({ repo: r, scans: (repoBuckets.get(r) && repoBuckets.get(r).scans) || 0 })),
      attribution: finalizeBucket(agg, mine, repoBuckets),
    };
  });
  const unattrBuckets = new Map();
  const unattrAgg = createBucket();
  for (const [repoKey, rb] of repoBuckets.entries()) {
    if (!assignedRepos.has(repoKey)) { unattrBuckets.set(repoKey, rb); mergeBucket(unattrAgg, rb); }
  }
  for (const [rawKey, rb] of rawUnnormalizedBuckets.entries()) { unattrBuckets.set(rawKey, rb); mergeBucket(unattrAgg, rb); }
  const unattrRepos = [...unattrBuckets.keys()].sort(cmpStr);
  return { clients: outClients, unattributed: { scans: unattrAgg.scans, repos: unattrRepos, ...finalizeBucket(unattrAgg, unattrRepos, unattrBuckets) } };
}

function buildClientHeaderHtml(client) {
  const safeName = escapeHtml(client && client.name);
  const logo = client && isSafeHttpsLogoUrl(client.logoUrl)
    ? `<img src="${escapeHtml(client.logoUrl)}" alt="${safeName} logo" style="max-height:64px" />` : '';
  return `<header style="display:flex;align-items:center;gap:1rem">${logo}<strong>${safeName}</strong></header>`;
}

function buildClientReportMarkdown(client, range) {
  const period = range && range.period ? String(range.period) : '';
  const attr = client && client.attribution && typeof client.attribution === 'object' ? client.attribution : null;
  const repos = Array.isArray(client && client.repos) ? client.repos : [];
  const lines = [
    `# ${escapeMdText(client && client.name)}: scan activity ${escapeMdText(period)}`, '',
    `**${parseNonNegInt(client && client.scans)}** scans across **${repos.length}** repositories.`, '',
    '## Billing Attribution', '', '| Metric | Value |', '| --- | --- |',
    `| Paid Scans (completed) | ${attr ? parseNonNegInt(attr.paidScans) : 0} |`,
    `| Free Scans (completed) | ${attr ? parseNonNegInt(attr.freeScans) : 0} |`,
    `| Pending / Failed Scans (unbilled) | ${attr ? parseNonNegInt(attr.unbilledScans) : 0} |`,
    `| Attributed Spend | ${attr ? formatTotalsByCurrency(attr.totalsByCurrency) : 'None'} |`,
  ];
  if (attr && attr.multiCurrency) lines.push('', '> Multiple currencies recorded in this period; totals are reported per currency and are not summed.');
  if (attr && Array.isArray(attr.byTier) && attr.byTier.length > 0) {
    lines.push('', '### Spend by Tier', '', '| Tier | Total Scans | Paid Scans | Attributed Spend |', '| --- | --- | --- | --- |',
      ...attr.byTier.map((t) => `| ${escapeMdText(t.tier)} | ${parseNonNegInt(t.scans)} | ${parseNonNegInt(t.paidScans)} | ${formatTotalsByCurrency(t.totalsByCurrency)} |`));
  }
  const repoRows = attr && Array.isArray(attr.byRepo)
    ? attr.byRepo
    : (Array.isArray(client && client.repoScans) ? client.repoScans.map((r) => ({ repo: r.repo, scans: parseNonNegInt(r.scans), paidScans: 0, totalsByCurrency: {} })) : []);
  lines.push('', '## Repository Breakdown', '', '| Repository | Scans | Paid Scans | Attributed Spend |', '| --- | --- | --- | --- |',
    ...repoRows.map((r) => `| ${escapeMdText(r.repo)} | ${parseNonNegInt(r.scans)} | ${parseNonNegInt(r.paidScans)} | ${formatTotalsByCurrency(r.totalsByCurrency)} |`));
  return lines.join('\n');
}

const formatTiersCsv = (byTier) => (Array.isArray(byTier) ? byTier.map((t) => `${t.tier}:${parseNonNegInt(t.scans)} (${formatTotalsByCurrency(t.totalsByCurrency)})`).join('; ') : '');

function csvRowFor(period, id, name, scope, repoCount, scans, a) {
  return [
    period, id, name, scope, repoCount, parseNonNegInt(scans),
    parseNonNegInt(a.paidScans), parseNonNegInt(a.freeScans), parseNonNegInt(a.unbilledScans),
    a.multiCurrency ? 'MULTI' : (a.currency ? String(a.currency).toUpperCase() : ''),
    a.totalCents === null || a.totalCents === undefined ? '' : parseNonNegInt(a.totalCents),
    formatTotalsByCurrency(a.totalsByCurrency), formatTiersCsv(a.byTier),
  ];
}

function renderAttributionCsv(clients, range, unattributed = null) {
  const period = range && range.period ? String(range.period) : '';
  const rows = [['period', 'client_id', 'client_name', 'scope', 'repos', 'scans', 'paid_scans', 'free_scans', 'unbilled_scans', 'currency', 'total_cents', 'totals_by_currency', 'tiers']];
  for (const c of Array.isArray(clients) ? clients : []) {
    rows.push(csvRowFor(period, c.id ?? '', c.name ?? '', 'client', Array.isArray(c.repos) ? c.repos.length : 0, c.scans, (c && c.attribution) || {}));
  }
  if (unattributed && parseNonNegInt(unattributed.scans) > 0) {
    rows.push(csvRowFor(period, '', 'Unattributed', 'unattributed', Array.isArray(unattributed.repos) ? unattributed.repos.length : 0, unattributed.scans, unattributed));
  }
  return `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;
}

module.exports = {
  parseNonNegInt, parseDecimalToCents, normalizeCurrency, formatCents, formatTotalsByCurrency,
  escapeHtml, escapeMdText, isSafeHttpsLogoUrl, csvCell, summarizeCurrencyTotals, normalizeScanRow,
  aggregateClientAttribution, buildClientHeaderHtml, buildClientReportMarkdown, renderAttributionCsv,
};
