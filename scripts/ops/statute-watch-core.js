'use strict';

/**
 * Global Statute-Watch registry and feed/API response parser.
 *
 * Monitors official free government legislation APIs and XML/Atom feeds across
 * the core jurisdictions GateTest operates in (New Zealand, UK, EU, US, Australia)
 * so changes to consumer, fair-trading, privacy, or computer-access statutes
 * trigger an immediate alert for legal review.
 *
 * Three-state honesty:
 *  - UNCHANGED: official endpoint responded 200 and fingerprint matches baseline.
 *  - CHANGED: official endpoint responded 200 and fingerprint differs from baseline.
 *  - NOT CHECKED: endpoint unreachable, timed out, or returned non-200/unparseable body.
 *    Never fakes UNCHANGED when a check could not execute.
 */

const crypto = require('node:crypto');

const STATUTE_WATCH_LIST = Object.freeze([
  // New Zealand — Parliamentary Counsel Office (legislation.govt.nz / api.legislation.govt.nz)
  {
    id: 'nz-cga-1993',
    jurisdiction: 'NZ',
    title: 'Consumer Guarantees Act 1993 (NZ)',
    relevance: 'Consumer guarantees, B2B s 43 contracting-out, refund & remedy hierarchy',
    url: 'https://www.legislation.govt.nz/act/public/1993/0091/latest/whole.html',
    feedUrl: 'https://www.legislation.govt.nz/act/public/1993/0091/latest/whole.html',
    format: 'nz-pco-html',
  },
  {
    id: 'nz-fta-1986',
    jurisdiction: 'NZ',
    title: 'Fair Trading Act 1986 (NZ)',
    relevance: 'B2B s 5D contracting-out (ss 9, 12A, 13, 14(1)) & Unfair Contract Terms (< NZ$250k small trade)',
    url: 'https://www.legislation.govt.nz/act/public/1986/0121/latest/whole.html',
    feedUrl: 'https://www.legislation.govt.nz/act/public/1986/0121/latest/whole.html',
    format: 'nz-pco-html',
  },
  {
    id: 'nz-privacy-2020',
    jurisdiction: 'NZ',
    title: 'Privacy Act 2020 (NZ)',
    relevance: 'Information Privacy Principles (IPP 1-13), cross-border transfers, Privacy Officer, breach notification',
    url: 'https://www.legislation.govt.nz/act/public/2020/0031/latest/whole.html',
    feedUrl: 'https://www.legislation.govt.nz/act/public/2020/0031/latest/whole.html',
    format: 'nz-pco-html',
  },
  {
    id: 'nz-ccla-2017',
    jurisdiction: 'NZ',
    title: 'Contract and Commercial Law Act 2017 (NZ)',
    relevance: 'Electronic contracting, misrepresentation & non-reliance clauses',
    url: 'https://www.legislation.govt.nz/act/public/2017/0005/latest/whole.html',
    feedUrl: 'https://www.legislation.govt.nz/act/public/2017/0005/latest/whole.html',
    format: 'nz-pco-html',
  },
  {
    id: 'nz-crimes-1961',
    jurisdiction: 'NZ',
    title: 'Crimes Act 1961 (NZ) — Computer Access Offences',
    relevance: 'Authorised-target scanning warranty (ss 249-252)',
    url: 'https://www.legislation.govt.nz/act/public/1961/0043/latest/whole.html',
    feedUrl: 'https://www.legislation.govt.nz/act/public/1961/0043/latest/whole.html',
    format: 'nz-pco-html',
  },
  // United Kingdom — legislation.gov.uk official REST/Atom/XML API
  {
    id: 'uk-cra-2015',
    jurisdiction: 'UK',
    title: 'Consumer Rights Act 2015 (UK)',
    relevance: 'UK digital content & services consumer remedies',
    url: 'https://www.legislation.gov.uk/ukpga/2015/15/contents',
    feedUrl: 'https://www.legislation.gov.uk/ukpga/2015/15/data.feed',
    format: 'atom',
  },
  {
    id: 'uk-dpa-2018',
    jurisdiction: 'UK',
    title: 'Data Protection Act 2018 / UK GDPR (UK)',
    relevance: 'UK GDPR data processing, UK Addendum, session replay consent',
    url: 'https://www.legislation.gov.uk/ukpga/2018/12/contents',
    feedUrl: 'https://www.legislation.gov.uk/ukpga/2018/12/data.feed',
    format: 'atom',
  },
  // European Union — EU Publications Office Cellar API (official machine-readable endpoint)
  {
    id: 'eu-gdpr-2016',
    jurisdiction: 'EU',
    title: 'General Data Protection Regulation (EU 2016/679)',
    relevance: 'EU DPA Art. 28, SCCs, data minimisation & consent',
    url: 'https://eur-lex.europa.eu/eli/reg/2016/679/oj',
    feedUrl: 'https://publications.europa.eu/resource/celex/32016R0679',
    format: 'xml',
  },
  {
    id: 'eu-crd-2011',
    jurisdiction: 'EU',
    title: 'Consumer Rights Directive (2011/83/EU)',
    relevance: '14-day digital content withdrawal right & affirmative waiver',
    url: 'https://eur-lex.europa.eu/eli/dir/2011/83/oj',
    feedUrl: 'https://publications.europa.eu/resource/celex/32011L0083',
    format: 'xml',
  },
  // Australia — Federal Register of Legislation
  {
    id: 'au-acl-2010',
    jurisdiction: 'AU',
    title: 'Competition and Consumer Act 2010 — Australian Consumer Law',
    relevance: 'Mandatory Australian consumer guarantees & refund text',
    url: 'https://www.legislation.gov.au/C2004A00109/latest/text',
    feedUrl: 'https://www.legislation.gov.au/C2004A00109/latest/text',
    format: 'html-meta',
  },
  // United States — Federal (18 U.S.C. 1030 CFAA via Cornell LII)
  {
    id: 'us-cfaa-1030',
    jurisdiction: 'US',
    title: 'Computer Fraud and Abuse Act (18 U.S.C. § 1030)',
    relevance: 'Authorised repository/URL scanning warranty',
    url: 'https://www.law.cornell.edu/uscode/text/18/1030',
    feedUrl: 'https://www.law.cornell.edu/uscode/text/18/1030',
    format: 'html-meta',
  },
]);

/**
 * Extract a stable revision marker and content fingerprint from an official
 * XML, Atom, JSON, or HTML metadata response.
 */
function parseStatuteFeedResponse(body, headers = {}, format = 'xml') {
  if (typeof body !== 'string' || body.trim().length === 0) {
    return { ok: false, reason: 'empty_response' };
  }
  const lowerHeaders = {};
  for (const [k, v] of Object.entries(headers || {})) {
    lowerHeaders[k.toLowerCase()] = String(v);
  }
  const etag = lowerHeaders.etag || null;
  const lastModified = lowerHeaders['last-modified'] || null;

  let revisionDate = null;
  if (format === 'nz-pco-html') {
    const m = /(?:Version|Reprint)\s+as\s+at\s+([0-9]{1,2}\s+[A-Za-z]+\s+[0-9]{4})/i.exec(body);
    revisionDate = m ? m[1] : null;
  } else if (format === 'xml') {
    const m = /date\.as\.at="([^"]+)"|date\.reprint="([^"]+)"|<updated>([^<]+)<\/updated>|lastModificationDate[^>]*>([^<]+)</i.exec(body);
    revisionDate = m ? (m[1] || m[2] || m[3] || m[4]) : null;
  } else if (format === 'atom') {
    const m = /<updated>([^<]+)<\/updated>/i.exec(body);
    revisionDate = m ? m[1] : null;
  } else if (format === 'json') {
    try {
      const parsed = JSON.parse(body);
      revisionDate = parsed.updated || parsed.lastModified || parsed.version || null;
    } catch {
      return { ok: false, reason: 'invalid_json' };
    }
  } else {
    const m = /<meta[^>]+name=["'](?:dcterms\.modified|last-modified|DC\.date)["'][^>]+content=["']([^"']+)["']/i.exec(body);
    revisionDate = m ? m[1] : null;
  }

  const basis = revisionDate || lastModified || etag || body.slice(0, 65536);
  const fingerprint = crypto.createHash('sha256').update(basis).digest('hex').slice(0, 24);
  return {
    ok: true,
    revisionDate,
    lastModified,
    etag,
    fingerprint,
  };
}

/**
 * Compare one statute probe result against the committed baseline with
 * strict three-state honesty: UNCHANGED | CHANGED | NOT CHECKED.
 */
function evaluateStatuteStatus(statute, probe, baselineEntry) {
  if (!probe || probe.ok !== true) {
    return {
      id: statute.id,
      jurisdiction: statute.jurisdiction,
      title: statute.title,
      status: 'NOT CHECKED',
      reason: (probe && probe.reason) || 'probe_failed',
      url: statute.url,
    };
  }
  if (!baselineEntry || !baselineEntry.fingerprint) {
    return {
      id: statute.id,
      jurisdiction: statute.jurisdiction,
      title: statute.title,
      status: 'NOT CHECKED',
      reason: 'no_baseline_recorded',
      observed: { revisionDate: probe.revisionDate, fingerprint: probe.fingerprint },
      url: statute.url,
    };
  }
  const changed = baselineEntry.fingerprint !== probe.fingerprint;
  return {
    id: statute.id,
    jurisdiction: statute.jurisdiction,
    title: statute.title,
    status: changed ? 'CHANGED' : 'UNCHANGED',
    baselineFingerprint: baselineEntry.fingerprint,
    observedFingerprint: probe.fingerprint,
    revisionDate: probe.revisionDate || probe.lastModified || null,
    url: statute.url,
  };
}

module.exports = {
  STATUTE_WATCH_LIST,
  parseStatuteFeedResponse,
  evaluateStatuteStatus,
};
