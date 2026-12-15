'use strict';

/**
 * The legal policy set (Craig 2026-11-22: GateTest carries the same seventeen
 * policies as its sister product, with the Consumer Guarantees Act treated as
 * binding).
 *
 * What this file holds:
 *   1. all seventeen policies are in the one list; each is either served,
 *      linked and in the sitemap, or GATED with the facts it waits for named;
 *   2. the gate has a control pair: closed on today's facts, open on a full
 *      record, and a gated document cannot be rendered around the gate;
 *   3. no document renders a gap: no null, undefined, bracket or filler;
 *   4. the Terms price table equals the pricing data, tier for tier;
 *   5. the sub-processor list says where the database really is;
 *   6. the Refund Policy puts the statutory remedies first and never states
 *      "no refunds" bare;
 *   7. the SLA promises no figure the service does not measure, and pays
 *      credits in time only;
 *   8. the cookie table covers the cookie names the code sets;
 *   9. in-text links on a policy are a 28 px target.
 */
const { describe, it, before } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { installTsRequire } = require('./helpers/route-harness');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const LEGAL = path.join(APP, 'legal');
const F = require(path.join(LEGAL, '_facts.js'));
const P = require(path.join(LEGAL, '_pages.js'));
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

const PART2_PAGES = [];
const SEVENTEEN = [
  'terms', 'acceptable-use', 'sla', 'refunds', 'dmca',
  'privacy', 'cookies', 'dpa', 'sub-processors', 'do-not-sell', 'california-notice', 'children',
  'security', 'ai-transparency', 'accessibility', 'compliance', 'impressum',
].filter((s) => !PART2_PAGES.includes(s));
const GATED = ['compliance', 'impressum'];
const FULL_COMPANY = {
  registeredName: 'Example Registered Co', registrationNumber: '9429000000000', registeredOffice: '1 Example Street, Auckland 1010, New Zealand',
  countryOfRegistration: 'New Zealand', responsiblePerson: 'A. Director', taxNumber: null, euRepresentative: null, ukRepresentative: null,
  complianceStatementApproved: '2026-12-01',
};

/** Every string a reader would see in a document, joined. */
function renderedText(doc) {
  const out = [doc.title, doc.intro || ''];
  for (const s of doc.sections) {
    out.push(s.heading);
    for (const b of s.body) {
      if ('p' in b) out.push(b.p);
      else if ('h3' in b) out.push(b.h3);
      else if ('list' in b) out.push(...b.list);
      else out.push(...b.table.headers, ...b.table.rows.flat());
    }
  }
  return out.join('\n');
}

let docs = {};
before(() => {
  installTsRequire();
  for (const slug of SEVENTEEN.filter((s) => !GATED.includes(s))) {
    docs[slug] = require(path.join(LEGAL, slug, `${slug}-content.ts`)).DOC;
  }
});

describe('the seventeen policies', () => {
  it('the one list holds exactly the seventeen, each with a label and a group', () => {
    assert.deepEqual(P.LEGAL_PAGES.map((p) => p.slug), SEVENTEEN);
    for (const p of P.LEGAL_PAGES) {
      assert.equal(p.href, `/legal/${p.slug}`);
      assert.ok(p.label.length > 3 && P.LEGAL_GROUPS.includes(p.group), p.slug);
    }
  });

  it('every published policy has a page with a canonical from siteUrl() and a content module', () => {
    const published = P.publishedLegalPages().map((p) => p.slug);
    assert.deepEqual(published, SEVENTEEN.filter((s) => !GATED.includes(s)));
    for (const slug of published) {
      const page = read(`website/app/legal/${slug}/page.tsx`);
      assert.ok(page.includes(`canonical: siteUrl("/legal/${slug}")`), `${slug}: canonical must come from siteUrl()`);
      assert.doesNotMatch(page, /https?:\/\/gatetest\./, `${slug}: no typed domain`);
      assert.ok(docs[slug] && docs[slug].sections.length >= 4, `${slug}: content`);
    }
  });

  it('every published policy is linked from the footer and the document rail, and listed in the sitemap', () => {
    const footer = read('website/app/components/Footer.tsx');
    assert.match(footer, /publishedLegalPages\(\)/, 'the footer builds its legal links from the one list');
    assert.doesNotMatch(footer, /href="\/legal\//, 'no hand-typed legal link in the footer (it would bypass the gate)');
    assert.match(read('website/app/components/legal/LegalDocument.tsx'), /publishedLegalPages\(\)/);
    const { sitemapStaticRoutes } = require(path.join(APP, 'lib', 'seo', 'static-routes.js'));
    const listed = sitemapStaticRoutes(APP);
    for (const p of P.publishedLegalPages()) assert.ok(listed.includes(p.href), `${p.href} missing from the sitemap`);
  });
});

describe('gated policies: not linked, not listed, 404, until their facts exist', () => {
  it('each gated policy names the company facts it waits for, and COMPANY_REQUIRED holds no placeholders', () => {
    assert.ok(F.COMPANY_REQUIRED.length >= 5);
    for (const k of F.COMPANY_REQUIRED) {
      assert.ok(k in F.COMPANY, `COMPANY.${k} missing from _facts.js`);
      assert.equal(F.COMPANY[k], null, `COMPANY.${k} should remain null until registered company facts are recorded`);
    }
    for (const slug of GATED) {
      const missing = P.missingFacts(slug);
      assert.ok(missing.length > 0, `${slug} is open: move it out of GATED here and out of app/legal/(gated) in the same commit`);
      for (const k of missing) assert.ok(k in F.COMPANY, `${slug} waits for COMPANY.${k}, which _facts.js does not define`);
      assert.equal(P.isPublished(slug), false);
    }
    assert.deepEqual(P.gatedLegalRoutes(), GATED.map((s) => `/legal/${s}`));
  });

  it('a gated route is out of the sitemap and the IndexNow list, and its page answers notFound()', () => {
    const { sitemapStaticRoutes, discoverStaticRoutes, isExcluded } = require(path.join(APP, 'lib', 'seo', 'static-routes.js'));
    const { LEGAL_SLUGS } = require(path.join(APP, 'lib', 'seo', 'all-urls.js'));
    for (const slug of GATED) {
      const route = `/legal/${slug}`;
      assert.ok(discoverStaticRoutes(APP).includes(route), `${route}: the page file exists (written, waiting)`);
      assert.ok(isExcluded(route) && !sitemapStaticRoutes(APP).includes(route), `${route} must not be listed`);
      assert.ok(!LEGAL_SLUGS.includes(slug));
      const page = read(`website/app/legal/(gated)/${slug}/page.tsx`);
      assert.match(page, /const OPEN = isPublished\("[a-z-]+"\);/);
      assert.match(page, /if \(!OPEN\) notFound\(\);/);
      assert.match(page, /robots: \{ index: false, follow: false \}/);
    }
  });

  it('control pair: the gate opens on a complete record and stays shut when one required fact is blank', () => {
    for (const slug of GATED) {
      assert.equal(P.isPublished(slug, FULL_COMPANY), true, `${slug} opens on a full record`);
      assert.equal(P.isPublished(slug, { ...FULL_COMPANY, registeredOffice: '  ' }), false, `${slug}: a blank address keeps it shut`);
    }
    assert.equal(P.isPublished('impressum', { ...FULL_COMPANY, complianceStatementApproved: null }), true);
    assert.equal(P.isPublished('compliance', { ...FULL_COMPANY, complianceStatementApproved: null }), false, 'registering the company alone never publishes the compliance statements');
    assert.deepEqual(P.publishedLegalPages(FULL_COMPANY).map((p) => p.slug), SEVENTEEN);
    assert.throws(() => P.missingFacts('nonexistent-policy'), /is not in LEGAL_PAGES/);
  });

  it('a gated document cannot be built around the gate, and a full record renders with no gap', () => {
    for (const slug of GATED) {
      const { buildDoc } = require(path.join(LEGAL, '(gated)', slug, `${slug}-content.ts`));
      assert.throws(() => buildDoc(F.COMPANY), /company facts missing/, `${slug} must refuse today's record`);
      const text = renderedText(buildDoc(FULL_COMPANY));
      assert.doesNotMatch(text, /\bnull\b|\bundefined\b/, slug);
      assert.ok(text.includes(FULL_COMPANY.registeredName) && text.includes(FULL_COMPANY.registrationNumber), slug);
    }
    const imp = require(path.join(LEGAL, '(gated)', 'impressum', 'impressum-content.ts')).buildDoc;
    assert.ok(!imp(FULL_COMPANY).sections.some((s) => s.id === 'eu-representative'), 'an absent optional fact leaves its section out');
    assert.ok(imp({ ...FULL_COMPANY, euRepresentative: 'Example Rep, Dublin' }).sections.some((s) => s.id === 'eu-representative'));
  });
});

describe('no policy renders a gap or filler', () => {
  const FORBIDDEN = [/\blorem\b/i, /\bipsum\b/i, /\bnull\b/, /\bundefined\b/, /\bTBD\b/, /\bTODO\b/, /coming soon/i, /\[object Object\]/, /\bNaN\b/];

  it('control: the scanner fires on a planted gap', () => {
    const planted = renderedText({ title: 'T', sections: [{ heading: 'H', body: [{ p: 'Registered office: null.' }, { list: ['lorem ipsum'] }] }] });
    assert.ok(FORBIDDEN.some((re) => re.test(planted)));
  });

  it('every published document is clean, and no bracket is left for filling', () => {
    for (const [slug, doc] of Object.entries(docs)) {
      const text = renderedText(doc);
      for (const re of FORBIDDEN) assert.doesNotMatch(text, re, `${slug}: ${re}`);
      // Markdown links are [label](href); any other square bracket is a blank left to fill.
      const withoutLinks = text.replace(/\[[^\]]+\]\([^)]+\)/g, '');
      assert.doesNotMatch(withoutLinks, /\[[^\]]*\]/, `${slug}: a bracket left for filling`);
      const ids = doc.sections.map((s) => s.id);
      assert.equal(new Set(ids).size, ids.length, `${slug}: duplicate section id`);
    }
  });

  it('every link between documents points at a published page and a section that exists', () => {
    const published = new Set(P.publishedLegalPages().map((p) => p.slug));
    for (const [slug, doc] of Object.entries(docs)) {
      for (const m of renderedText(doc).matchAll(/\]\(\/legal\/([a-z-]+)(?:#([a-z0-9-]+))?\)/g)) {
        assert.ok(published.has(m[1]), `${slug} links to /legal/${m[1]}, which is not published`);
        if (m[2]) assert.ok(docs[m[1]].sections.some((s) => s.id === m[2]), `${slug} links to /legal/${m[1]}#${m[2]}, which does not exist`);
      }
    }
  });
});

describe('the Terms price table is the pricing data', () => {
  it('every checkout tier and the No-Slop Gate appear at the price checkout charges', () => {
    const { TIERS } = require(path.join(APP, 'lib', 'checkout-tiers.ts'));
    const noSlop = require(path.join(APP, 'lib', 'no-slop-gate-product.js'));
    const { usd } = require(path.join(LEGAL, 'terms', 'terms-facts.ts'));
    const billing = docs.terms.sections.find((s) => s.id === 'plans-fees-and-billing');
    const table = billing.body.find((b) => 'table' in b).table.rows;
    const priceOf = (name) => {
      const row = table.find((r) => r[0] === `**${name}**`);
      assert.ok(row, `the Terms price table has no row for "${name}"`);
      return row[1];
    };
    for (const [key, tier] of Object.entries(TIERS)) {
      const expected = tier.recurring ? `${usd(tier.priceInCents)} per month` : usd(tier.priceInCents);
      assert.equal(priceOf(tier.name), expected, `tier ${key}`);
    }
    assert.equal(priceOf(noSlop.NO_SLOP_GATE_NAME), `US$${noSlop.NO_SLOP_GATE_USD_PER_MONTH} per month`);
    assert.equal(table.length, Object.keys(TIERS).length + 2, 'the table is every checkout tier plus No-Slop Gate plus Enterprise');
    assert.equal(priceOf(TIERS.web_scan.name), usd(TIERS.web_scan.priceInCents));
    assert.equal(priceOf(TIERS.wp_health.name), usd(TIERS.wp_health.priceInCents));
  });

  it('no price is typed into a Terms or Refund source file', () => {
    for (const rel of ['terms/terms-content.ts', 'terms/terms-content-2.ts', 'terms/terms-content-3.ts', 'refunds/refunds-content.ts', 'sla/sla-content.ts']) {
      assert.doesNotMatch(read(`website/app/legal/${rel}`), /US\$\d|\$\d{2,}/, `${rel} types a price`);
    }
  });
});

describe('the sub-processor list says where the database is', () => {
  it('the server host row carries the database, and no row sells a retired host as the live one', () => {
    const vultr = F.SUB_PROCESSORS.find((s) => s.name === 'Vultr');
    assert.match(vultr.purpose, /PostgreSQL database/);
    for (const s of F.SUB_PROCESSORS) {
      assert.doesNotMatch(s.purpose, /^Managed PostgreSQL database$/i, `${s.name}: the stale row`);
      if (/managed|database host/i.test(s.purpose) && s.name !== 'Vultr') assert.match(s.purpose, /Former|retired/i, `${s.name} is described as a current database host`);
    }
    assert.doesNotMatch(renderedText(docs['sub-processors']), /Managed PostgreSQL database/);
    assert.doesNotMatch(renderedText(docs.privacy), /Managed PostgreSQL database/);
  });

  it('the live driver choice is by URL, so the installed Neon package proves nothing about the host', () => {
    assert.match(read('website/app/lib/db.ts'), /createSql\(url\)/);
  });
});

describe('the Refund Policy: statutory rights first, nothing misleading', () => {
  it('opens with the consumer-law remedies and names each regime', () => {
    const doc = docs.refunds;
    assert.equal(doc.sections[0].id, 'your-legal-rights');
    const first = renderedText({ title: '', sections: [doc.sections[0]] });
    for (const needle of ['Consumer Guarantees Act 1993', 'Fair Trading Act 1986', 'Australian Consumer Law', 'European Union and United Kingdom', 'remedy the failure', 'of a substantial character', 'refund']) {
      assert.ok(first.includes(needle), `first section must mention: ${needle}`);
    }
  });

  it('never says "no refunds" bare, in a heading or anywhere else', () => {
    const doc = docs.refunds;
    for (const s of doc.sections) assert.doesNotMatch(s.heading, /no refund/i, `heading "${s.heading}"`);
    const text = renderedText(doc);
    assert.doesNotMatch(text, /all sales (are )?final/i);
    assert.doesNotMatch(text, /non-refundable/i);
    assert.doesNotMatch(text, /sole discretion/i);
    for (const m of text.matchAll(/[^.\n]*\b(?:do not|not) refund[^.\n]*\./gi)) {
      assert.match(m[0], /because|except|outside|unless/i, `an unqualified refusal: "${m[0].trim()}"`);
    }
  });

  it('a failed scan is re-run first and refunded if it cannot be; subscriptions are per organisation', () => {
    const text = renderedText(docs.refunds);
    assert.match(text, /First, we run it again/);
    assert.match(text, /If we cannot run it again\*\* within a reasonable time, we refund/);
    assert.doesNotMatch(text, /per account/i);
    assert.match(text, /per organisation/);
    assert.match(text, /No refund for a part-used period/);
    // The ids the support fact sheet cites.
    for (const id of ['payment-model', 'scan-did-not-complete', 'scan-delivered-no-refund', 'billing-errors', 'not-grounds-for-refund', 'continuous-cancellation', 'free-cli-tool', 'chargebacks']) {
      assert.ok(docs.refunds.sections.some((s) => s.id === id), `refunds section ${id}`);
    }
  });

  it('the Terms keep consumer guarantees whole, contract out under CGA s 43 + FTA s 5D for business, and enforce tier-1 defensive caps and walls', () => {
    const text = renderedText(docs.terms);
    assert.match(text, /Consumer rights come first/);
    assert.match(text, /applies only if you are in trade and acquire the Service in trade/);
    assert.match(text, /section 43/);
    assert.match(text, /section 5D/);
    assert.match(text, /sections 9, 12A, 13, and 14\(1\)/);
    assert.match(text, /fair and reasonable/);
    assert.match(text, new RegExp(`governed by the laws of ${F.GOVERNING_LAW}`));
    assert.match(text, new RegExp(`THE TOTAL FEES YOU ACTUALLY PAID TO ${F.LEGAL_ENTITY.toUpperCase()} IN THE ${F.LIABILITY_LOOKBACK_MONTHS} MONTHS`, 'i'));
    assert.match(text, new RegExp(`US\\$${F.LIABILITY_FREE_CAP_USD}`));
    assert.match(text, /provides \*\*no indemnification\*\* of any kind/);
    assert.match(text, /No Third-Party Reliance and Not a Certification/);
    assert.match(text, /High-Risk Activities/);
    assert.match(text, /Mass arbitration bellwether and batching protocol/);
    assert.match(text, new RegExp(`within \\*\\*${F.LIABILITY_CLAIM_LIMIT_YEARS} year\\*\\*`));
    assert.match(text, /do not accept service of legal process, court proceedings, or subpoenas by e-mail/i);
    assert.match(text, /not a direct competitor/i);
    assert.match(text, /similar Output/i);
    assert.doesNotMatch(text, /Legal process may be served by the same route/i);
  });
});

describe('the SLA promises only what is measured', () => {
  it('no uptime percentage, credits in time only, components from the status code', () => {
    const text = renderedText(docs.sla);
    assert.doesNotMatch(text, /\d+(\.\d+)?\s?%/, 'no percentage: none is measured');
    assert.match(text, /A credit is never paid in cash/);
    const { COMPONENT_NAMES } = require(path.join(APP, 'lib', 'public-status.js'));
    for (const c of COMPONENT_NAMES) assert.ok(text.includes(c), `status component ${c}`);
    assert.match(text, /Consumer Guarantees Act 1993/);
  });

  it('the credit is counted from what the incident record holds: start and end times, enforced for major incidents', () => {
    const status = require(path.join(APP, 'lib', 'public-status.js'));
    const record = JSON.parse(read('website/app/data/incidents.json'));
    assert.deepEqual(status.validateIncidents(record), []);
    for (const inc of record.incidents) assert.ok('startedAt' in inc && 'endedAt' in inc);
    const major = { date: '2026-11-01', title: 't', components: ['Hosted scans'], impact: 'major', resolved: true, summary: 's', startedAt: null, endedAt: null };
    assert.ok(status.validateIncidents([major]).length > 0, 'a resolved major incident with no times must be refused');
    assert.equal(typeof F.majorOutageMs(record, 2026, 11, Date.parse('2026-12-01T00:00:00Z')), 'number');
    const text = renderedText(docs.sla);
    assert.match(text, /between the recorded start and the recorded end/);
    assert.match(text, /Where a time was not recorded the entry says so/);
    assert.doesNotMatch(text, /with its start, its end, and its impact/, 'the old promise of a record we did not keep');
    const page = read('website/app/status/page.tsx');
    assert.match(page, /majorOutageMs\(incidentsData/);
    assert.match(page, /Start and end times not recorded/);
  });
});

describe('facts the new policies state are the code\'s', () => {
  it('the cookie table covers every cookie name the application sets', () => {
    const listed = F.COOKIES.filter((c) => c.kind === 'cookie').flatMap((c) => c.name.split('/').map((n) => n.trim()));
    const sources = {
      'website/app/lib/customer-session.ts': /CUSTOMER_COOKIE_NAME = "([a-z_]+)"/,
      'website/app/lib/admin-session.ts': /SESSION_COOKIE_NAME = "([a-z_]+)"/,
      'website/app/lib/admin-auth.ts': /const COOKIE_NAME = "([a-z_]+)"/,
      'website/app/lib/secrets/step-up.js': /FRESH_COOKIE_NAME = '([a-z_]+)'/,
      'website/app/lib/control/session.ts': /CONSOLE_COOKIE = "([a-z_]+)"/,
      'website/app/lib/scan-claim.js': /CLAIM_COOKIE = '([a-z_]+)'/,
      'website/app/api/github/admin-login/route.ts': /STATE_COOKIE_NAME = "([a-z_]+)"/,
      'website/app/api/integrations/sentry/connect/route.ts': /cookies\.set\("([a-z_]+)"/,
    };
    for (const [rel, re] of Object.entries(sources)) {
      const m = re.exec(read(rel));
      assert.ok(m, `${rel} no longer matches ${re}`);
      assert.ok(listed.includes(m[1]), `cookie ${m[1]} (${rel}) is not in _facts.js COOKIES`);
    }
    const claimSecs = /CLAIM_MAX_AGE_SECONDS = (\d+) \* (\d+)/.exec(read('website/app/lib/scan-claim.js'));
    assert.equal(F.SCAN_CLAIM_MINUTES * 60, Number(claimSecs[1]) * Number(claimSecs[2]));
  });

  it('the security policy and security.txt name the same mailbox; ages match the Terms', () => {
    assert.equal(F.SECURITY_CONTACT, F.SUPPORT_EMAIL);
    assert.ok(read('website/public/.well-known/security.txt').includes(`mailto:${F.SECURITY_CONTACT}`));
    assert.ok(renderedText(docs.terms).includes(`at least ${F.ACCOUNT_MINIMUM_AGE} years old`));
    assert.ok(renderedText(docs.privacy).includes(`under ${F.CHILD_AGE}`));
    assert.ok(renderedText(docs.children).includes(`under ${F.CHILD_AGE}`));
  });

  it('AI transparency states standard retention, never zero retention, and names the providers from the list', () => {
    const text = renderedText(docs['ai-transparency']);
    assert.ok(text.includes(`standard ${F.AI_PROVIDER_RETENTION_DAYS} days`));
    assert.match(text, /not a zero-data-retention arrangement/);
    assert.match(text, /A person must review and test every AI-generated change/);
    assert.doesNotMatch(read('website/app/legal/ai-transparency/ai-transparency-content.ts'), /Anthropic|OpenAI|Claude\b/, 'provider names come from _facts.js, not typing');
  });
});

describe('AI safeguards are claimed only where the code applies them', () => {
  // The two safeguards live in lib/prompt-injection-guard.js. A page may name
  // a feature as guarded only while that feature's module calls the guard.
  const calls = (rel, fn) => new RegExp(`\\b${fn}\\(`).test(read(rel).replace(/^\s*(\*|\/\/).*$/gm, ''));
  const INPUT_AND_OUTPUT = {
    'fix review': 'website/app/lib/pair-review.js',
    'architecture notes': 'website/app/lib/architecture-annotator.js',
    'Forensic diagnosis': 'src/core/nuclear-diagnoser.js',
    'finding correlation': 'website/app/lib/cross-finding-correlator.js',
    'the summary reports': 'website/app/lib/executive-summary.js',
  };
  const NEITHER = {
    'Whole-file fix generation': 'website/app/api/scan/fix/route.ts',
    'AI review during a scan': 'website/app/lib/scan-modules/ai.ts',
    'platform fix generation (part of whole-file fix generation)': 'website/app/lib/platform-fix-generator.ts',
    'finding guidance (AI review during a scan)': 'website/app/api/scan/guidance/route.ts',
  };

  it('every feature named as guarded wraps its input and checks its output; line-level fixes wrap their input', () => {
    const guardedInvokeChecksOutput = calls('website/app/lib/guarded-ai-invoke.js', 'scanOutputForLeaks');
    for (const [feature, rel] of Object.entries(INPUT_AND_OUTPUT)) {
      assert.ok(calls(rel, 'wrapUntrusted'), `${feature}: ${rel} no longer wraps untrusted input`);
      const checksOutput = calls(rel, 'scanOutputForLeaks') || (guardedInvokeChecksOutput && calls(rel, 'invokeGuardedAi'));
      assert.ok(checksOutput, `${feature}: ${rel} no longer checks model output`);
    }
    assert.ok(calls('lib/surgical-fix.js', 'wrapUntrusted'));
    assert.ok(!calls('lib/surgical-fix.js', 'scanOutputForLeaks'), 'line-level fixes now check output: say so on the three pages');
  });

  it('the paths named as unguarded really are; when one gains the guard this fails so the pages are updated', () => {
    for (const [feature, rel] of Object.entries(NEITHER)) {
      assert.doesNotMatch(read(rel), /prompt-injection-guard/, `${feature} (${rel}) now imports the guard. Update, in one commit: PROMPT_GUARD and OUTPUT_CHECK in website/app/legal/ai-transparency/ai-transparency-content.ts (the "do not add that wrapper yet" list and the "A generated fix is not put through that check" sentence); the "**Prompt-injection guard.**" and "**Output screening.**" bullets in website/app/trust/trust-content-2.ts; the "do not have these two safeguards yet" line in website/app/legal/dpa/dpa-content-2.ts; and the NEITHER / INPUT_AND_OUTPUT maps in this test`);
    }
  });

  it('AI Transparency, /trust and the DPA make the same scoped claim, and none makes the blanket one', () => {
    const { PROMPT_GUARD, OUTPUT_CHECK } = require(path.join(LEGAL, 'ai-transparency', 'ai-transparency-content.ts'));
    for (const feature of [...Object.keys(INPUT_AND_OUTPUT), 'line-level fixes']) assert.ok(PROMPT_GUARD.includes(feature), feature);
    for (const feature of Object.keys(INPUT_AND_OUTPUT)) assert.ok(OUTPUT_CHECK.includes(feature), feature);
    for (const feature of ['Whole-file fix generation', 'the optional second-opinion review', 'generated tests', 'AI review during a scan']) assert.ok(PROMPT_GUARD.includes(feature), `${feature} must be named as not wrapped`);
    assert.match(OUTPUT_CHECK, /A generated fix is not put through that check/);
    const pages = {
      'ai-transparency': renderedText(docs['ai-transparency']),
      trust: read('website/app/trust/trust-content-2.ts'),
      dpa: renderedText(docs.dpa),
    };
    for (const [name, text] of Object.entries(pages)) {
      assert.doesNotMatch(text, /Repository content is screened for|is screened for (leaked )?secrets|File content is screened/, `${name} still makes the blanket claim`);
      assert.match(text, /Whole-file fix generation/, `${name} must name the unguarded path`);
    }
  });
});

describe('the trust and product pages agree with the sub-processor list about the database', () => {
  it('no page names the retired host as the database', () => {
    for (const rel of ['website/app/trust/trust-content.ts', 'website/app/how-it-works/page.tsx']) {
      assert.doesNotMatch(read(rel), /Neon/, `${rel} still names the retired database host`);
      assert.doesNotMatch(read(rel), /managed PostgreSQL|Encrypted at rest by the provider/i, rel);
    }
    assert.match(read('website/app/trust/trust-content.ts'), /PostgreSQL we run ourselves/);
    // The backup claim on /trust: the script refuses the off-box copy without encryption.
    assert.match(read('scripts/gatetest-db-backup.sh'), /cannot encrypt, so no off-box push/);
  });
});

describe('no page claims encryption at rest without a measured fact', () => {
  const F = require(path.join(LEGAL, '_facts.js'));
  const CLAIM = /encrypt(ed|ion)\s+at[\s-]rest|at[\s-]rest\s+encryption|managed (database|PostgreSQL)/i;
  // Everything a visitor can read: the whole app tree except the operator
  // console and route handlers. The compliance snapshot feeds the evidence
  // pack, so it is held to the same rule.
  const SKIP = new Set(['admin', 'api', 'node_modules']);
  const walk = (dir, out = []) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) { if (!SKIP.has(e.name)) walk(path.join(dir, e.name), out); } else if (/\.(tsx?|jsx?|json|mdx?)$/.test(e.name)) out.push(path.join(dir, e.name));
    }
    return out;
  };

  it('the fact has a source whenever it is claimed as verified', () => {
    assert.equal(typeof F.AT_REST_ENCRYPTION.verified, 'boolean');
    if (F.AT_REST_ENCRYPTION.verified) assert.ok(typeof F.AT_REST_ENCRYPTION.source === 'string' && F.AT_REST_ENCRYPTION.source.trim(), 'a verified claim names its measurement');
    else assert.equal(F.AT_REST_ENCRYPTION.source, null);
  });

  it('POSITIVE CONTROL: the pattern fires on the sentences this replaced, and stays quiet on what is true', () => {
    assert.match('The database is encrypted at rest by the managed database provider', CLAIM);
    assert.match("rely on the provider's encryption at rest", CLAIM);
    assert.match('Neon (managed PostgreSQL)', CLAIM);
    assert.doesNotMatch('tokens are encrypted with AES-256-GCM before they are written to the database', CLAIM);
    assert.doesNotMatch('SAST: reading the code at rest', CLAIM);
  });

  it('while unverified, no public file, and not the compliance snapshot, makes the claim', { skip: F.AT_REST_ENCRYPTION.verified }, () => {
    const hits = [];
    for (const file of walk(APP)) {
      if (file === path.join(LEGAL, '_facts.js')) continue; // the rule's own home describes the phrase
      fs.readFileSync(file, 'utf8').split('\n').forEach((line, i) => { if (CLAIM.test(line)) hits.push(`${path.relative(ROOT, file)}:${i + 1}`); });
    }
    assert.deepEqual(hits, []);
    const snapshot = read('website/app/lib/compliance-status.ts');
    assert.match(snapshot, /atRest: "not_verified"/);
    assert.doesNotMatch(snapshot, /Neon-managed|managed_by_neon/);
  });

  it('what the pages say instead is backed by the repository', () => {
    assert.match(read('infra/postgres/10-gatetest.conf'), /^listen_addresses = '127\.0\.0\.1'/m);
    assert.match(read('scripts/gatetest-db-backup.sh'), /cannot encrypt, so no off-box push/);
    assert.match(read('website/app/lib/external-integrations-store.js'), /aes-256-gcm/);
    // MCP keys are stored as SHA-256 hashes (never plaintext); /trust must state that accurately.
    assert.match(read('website/app/lib/mcp-subscription-store.js'), /api_key_hash/);
    assert.match(read('website/app/trust/trust-content.ts'), /Only a SHA-256 hash and a short prefix are persisted in PostgreSQL/);
  });
});

describe('wide policy tables stack on a phone', () => {
  it('a table of four or more columns uses the stacked layout with a label on every cell', () => {
    const src = read('website/app/components/legal/LegalDocument.tsx');
    assert.match(src, /const STACK_FROM_COLUMNS = 4;/);
    assert.match(src, /stack \? "v2-table v2-table-stack" : "v2-table"/);
    assert.match(src, /data-label=\{stack \? b\.table\.headers\[j\] : undefined\}/);
    assert.match(read('website/app/globals.css'), /\.v2-table-stack td::before \{\s*content: attr\(data-label\);/);
    const wide = (doc) => doc.sections.flatMap((s) => s.body).filter((b) => 'table' in b && b.table.headers.length >= 4).length;
    assert.ok(wide(docs.cookies) >= 2 && wide(docs['sub-processors']) >= 3, 'the cookie and sub-processor tables are the wide ones');
  });
});

describe('in-text links on a policy are tappable', () => {
  it('links carry vertical padding inside a 28 px line; contents and related-policy links are 36 px', () => {
    const src = read('website/app/components/legal/LegalDocument.tsx');
    assert.match(src, /const LINK = "py-1 /);
    assert.match(src, /text-sm text-\[var\(--v2-muted\)\] leading-7/);
    assert.match(src, /const NAV_LINK = `inline-flex items-center min-h-9 /);
    // Contents entries: 8 px above and below a 20 px line, wrapped or not.
    assert.match(src, /className="inline-block py-2 leading-5 hover:text-\[var\(--v2-fg\)\]"/);
  });
});
