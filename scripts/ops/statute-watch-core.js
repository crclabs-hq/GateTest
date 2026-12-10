'use strict';

/**
 * Global Statute-Watch registry & strict fail-closed parser (NZ, UK, EU, AU, US).
 * Source provenance is explicit per entry: `official: true` entries read the
 * government publisher's own feed; `official: false` entries read a labelled
 * secondary source (currently US only — see the entry comment) and every
 * result carries that flag so a report never presents secondary data as official.
 * Three-state honesty:
 *  - UNCHANGED: HTTP 200 with structured revision marker matching baseline.
 *  - CHANGED: HTTP 200 with structured revision marker differing from baseline.
 *  - BASELINED (CLI --write-baseline only): first fingerprint recorded, no prior entry.
 *  - NOT CHECKED: non-200, timeout, network error, or unparseable/missing marker
 *    (never hashes arbitrary SPA/WAF/error HTML as a fake check).
 */

const crypto = require('node:crypto');

const STATUTE_WATCH_LIST = Object.freeze([
  { id: 'nz-cga-1993', jurisdiction: 'NZ', title: 'Consumer Guarantees Act 1993 (NZ)', url: 'https://www.legislation.govt.nz/act/public/1993/0091/latest/whole.html', feedUrl: 'https://www.legislation.govt.nz/act/public/1993/0091/latest/whole.html', format: 'nz-pco-html', official: true },
  { id: 'nz-fta-1986', jurisdiction: 'NZ', title: 'Fair Trading Act 1986 (NZ)', url: 'https://www.legislation.govt.nz/act/public/1986/0121/latest/whole.html', feedUrl: 'https://www.legislation.govt.nz/act/public/1986/0121/latest/whole.html', format: 'nz-pco-html', official: true },
  { id: 'nz-privacy-2020', jurisdiction: 'NZ', title: 'Privacy Act 2020 (NZ)', url: 'https://www.legislation.govt.nz/act/public/2020/0031/latest/whole.html', feedUrl: 'https://www.legislation.govt.nz/act/public/2020/0031/latest/whole.html', format: 'nz-pco-html', official: true },
  { id: 'nz-ccla-2017', jurisdiction: 'NZ', title: 'Contract and Commercial Law Act 2017 (NZ)', url: 'https://www.legislation.govt.nz/act/public/2017/0005/latest/whole.html', feedUrl: 'https://www.legislation.govt.nz/act/public/2017/0005/latest/whole.html', format: 'nz-pco-html', official: true },
  { id: 'nz-crimes-1961', jurisdiction: 'NZ', title: 'Crimes Act 1961 (NZ) — Computer Access', url: 'https://www.legislation.govt.nz/act/public/1961/0043/latest/whole.html', feedUrl: 'https://www.legislation.govt.nz/act/public/1961/0043/latest/whole.html', format: 'nz-pco-html', official: true },
  // UK official contents/data.xml carries <dc:modified> (statute revision date, not live feed generation time).
  { id: 'uk-cra-2015', jurisdiction: 'UK', title: 'Consumer Rights Act 2015 (UK)', url: 'https://www.legislation.gov.uk/ukpga/2015/15/contents', feedUrl: 'https://www.legislation.gov.uk/ukpga/2015/15/contents/data.xml', format: 'uk-dc-xml', official: true },
  { id: 'uk-dpa-2018', jurisdiction: 'UK', title: 'Data Protection Act 2018 / UK GDPR (UK)', url: 'https://www.legislation.gov.uk/ukpga/2018/12/contents', feedUrl: 'https://www.legislation.gov.uk/ukpga/2018/12/contents/data.xml', format: 'uk-dc-xml', official: true },
  // EU Publications Office Cellar RDF/XML API.
  { id: 'eu-gdpr-2016', jurisdiction: 'EU', title: 'General Data Protection Regulation (EU 2016/679)', url: 'https://eur-lex.europa.eu/eli/reg/2016/679/oj', feedUrl: 'https://publications.europa.eu/resource/celex/32016R0679', format: 'eu-cellar-xml', official: true },
  { id: 'eu-crd-2011', jurisdiction: 'EU', title: 'Consumer Rights Directive (2011/83/EU)', url: 'https://eur-lex.europa.eu/eli/dir/2011/83/oj', feedUrl: 'https://publications.europa.eu/resource/celex/32011L0083', format: 'eu-cellar-xml', official: true },
  // Australia Federal Register of Legislation official OData latest compilation API.
  { id: 'au-acl-2010', jurisdiction: 'AU', title: 'Competition and Consumer Act 2010 (AU ACL)', url: 'https://www.legislation.gov.au/C2004A00109/latest/text', feedUrl: "https://api.prod.legislation.gov.au/v1/versions?%24filter=titleId%20eq%20'C2004A00109'%20and%20isLatest%20eq%20true&%24top=1", format: 'au-frl-json', official: true },
  // US 18 U.S.C. 1030 via Cornell LII — an UNOFFICIAL secondary source (structured
  // Last-Modified / meta). The official OLRC site (uscode.house.gov) currently serves
  // no per-section pages and govinfo's granule metadata is rate-limited, so neither
  // yields a dependable per-section revision marker; the entry is labelled, not hidden.
  { id: 'us-cfaa-1030', jurisdiction: 'US', title: 'Computer Fraud and Abuse Act (18 U.S.C. § 1030)', url: 'https://www.law.cornell.edu/uscode/text/18/1030', feedUrl: 'https://www.law.cornell.edu/uscode/text/18/1030', format: 'http-last-modified', official: false, source: 'Cornell LII (unofficial secondary source)' },
]);

const KNOWN_JURISDICTIONS = new Set(STATUTE_WATCH_LIST.map((s) => s.jurisdiction));

function extractMetaDate(body) {
  const m1 = /<meta\b[^>]*\bname=["'](?:dcterms\.modified|last-modified|DC\.date)["'][^>]*\bcontent=["']([^"']+)["']/i.exec(body);
  if (m1) return m1[1].trim();
  const m2 = /<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bname=["'](?:dcterms\.modified|last-modified|DC\.date)["']/i.exec(body);
  return m2 ? m2[1].trim() : null;
}

/**
 * Strictly parse a statute response into a structured revision marker.
 * Fails closed (`ok: false`) whenever no structured marker exists — NEVER
 * hashes arbitrary SPA shells or WAF/error HTML.
 */
function parseStatuteFeedResponse(body, headers = {}, format = 'nz-pco-html') {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'empty_response' };
  }
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lowerHeaders[k.toLowerCase()] = String(v);
  }
  const lastModified = lowerHeaders['last-modified'] || null;
  let revisionDate = null;
  let basis = null;

  if (format === 'nz-pco-html') {
    const m = /(?:Version|Reprint)\s+as\s+at\s+([0-9]{1,2}\s+[A-Za-z]+\s+[0-9]{4})/i.exec(body);
    if (m) { revisionDate = m[1].trim(); basis = `nz:${revisionDate}`; }
  } else if (format === 'uk-dc-xml') {
    const m = /<dc:modified>([^<]+)<\/dc:modified>|<dct:modified>([^<]+)<\/dct:modified>/i.exec(body);
    if (m) { revisionDate = (m[1] || m[2]).trim(); basis = `uk:${revisionDate}`; }
  } else if (format === 'eu-cellar-xml') {
    const m = /<LASTMODIFICATIONDATE\b[^>]*>[\s\S]{0,120}?<VALUE>([^<]+)<\/VALUE>[\s\S]{0,120}?<\/LASTMODIFICATIONDATE>|<(?:[a-z0-9_-]+:)?lastModificationDate\b[^>]*>([^<]+)<\/(?:[a-z0-9_-]+:)?lastModificationDate>/i.exec(body);
    if (m) { revisionDate = (m[1] || m[2]).trim(); basis = `eu:${revisionDate}`; }
  } else if (format === 'au-frl-json') {
    let parsed;
    try { parsed = JSON.parse(body); } catch { return { ok: false, reason: 'invalid_json' }; }
    const v = parsed && Array.isArray(parsed.value) ? parsed.value[0] : null;
    if (!v || typeof v !== 'object' || typeof v.registerId !== 'string' || !v.registerId.trim()) {
      return { ok: false, reason: 'missing_au_compilation' };
    }
    const compDate = (typeof v.registeredAt === 'string' && v.registeredAt.trim()) || (typeof v.start === 'string' && v.start.trim()) || '';
    if (!compDate) return { ok: false, reason: 'missing_revision_date' };
    revisionDate = `${v.registerId.trim()} (comp ${v.compilationNumber || 'n/a'}, ${compDate.slice(0, 10)})`;
    basis = `au:${v.titleId || ''}|${v.registerId.trim()}|${v.compilationNumber || ''}|${compDate}|${Boolean(v.hasUnincorporatedAmendments)}`;
  } else if (format === 'http-last-modified') {
    const metaDate = extractMetaDate(body);
    const chosen = metaDate || lastModified;
    if (chosen && typeof chosen === 'string' && chosen.trim()) {
      revisionDate = chosen.trim();
      basis = `http:${revisionDate}`;
    }
  } else {
    return { ok: false, reason: `unsupported_format:${format}` };
  }

  if (typeof basis !== 'string' || basis.length === 0 || !revisionDate) {
    return { ok: false, reason: 'missing_revision_marker' };
  }
  const fingerprint = crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24);
  return { ok: true, revisionDate, fingerprint };
}

function evaluateStatuteStatus(statute, probe, baselineEntry) {
  const base = { id: statute.id, jurisdiction: statute.jurisdiction, title: statute.title, official: statute.official === true, url: statute.url };
  if (!probe || probe.ok !== true) {
    return { ...base, status: 'NOT CHECKED', reason: (probe && probe.reason) || 'probe_failed' };
  }
  if (!baselineEntry || typeof baselineEntry.fingerprint !== 'string' || !baselineEntry.fingerprint) {
    return { ...base, status: 'NOT CHECKED', reason: 'no_baseline_recorded', observed: { revisionDate: probe.revisionDate, fingerprint: probe.fingerprint } };
  }
  return {
    ...base,
    status: baselineEntry.fingerprint !== probe.fingerprint ? 'CHANGED' : 'UNCHANGED',
    baselineFingerprint: baselineEntry.fingerprint,
    observedFingerprint: probe.fingerprint,
    revisionDate: probe.revisionDate,
  };
}

module.exports = {
  STATUTE_WATCH_LIST,
  KNOWN_JURISDICTIONS,
  parseStatuteFeedResponse,
  evaluateStatuteStatus,
};
