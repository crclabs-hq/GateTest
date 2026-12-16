'use strict';

/**
 * Permanent SEO Wave 2 metadata, structured-data, content-depth, and
 * copy-honesty ratchet covering:
 *   /product, /status, /for/nextjs, /coming, /changelog, /docs/baseline, /blog
 *
 * Note: /pricing (website/app/pricing/page.tsx) is G1:ZERO-TOUCH protected
 * without explicit Owner authorization and is intentionally excluded from edits.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');

const FORBIDDEN_VENDORS = /\b(claude|anthropic|opus|sonnet|fable|vultr|cloudflare|neon|resend|postgres|hetzner|aws|digitalocean|caddy|systemd|openai|gemini|vercel)\b/i;
const FORBIDDEN_OPEN_SOURCE = /\b(open[\s-]?source|mit\s+license|apache-2\.0|agpl|gpl|bsl|free\s+and\s+open)\b/i;
const FORBIDDEN_CLAIMS = /\b(SOC\s?2|SSO|SLA|certified|trusted\s+by|pen(?:etration)?[- ]?test(?:ing|s)?)\b/i;

const WAVE2_PAGES = [
  { route: '/product', file: 'product/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList'] },
  { route: '/status', file: 'status/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList'], allowSlaLegalHref: true },
  { route: '/for/nextjs', file: 'for/nextjs/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList', 'FAQPage'], usesMarketingTemplate: true },
  { route: '/coming', file: 'coming/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList'] },
  { route: '/changelog', file: 'changelog/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList'] },
  { route: '/docs/baseline', file: 'docs/baseline/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['BreadcrumbList', 'FAQPage'] },
  { route: '/blog', file: 'blog/page.tsx', minDesc: 120, maxDesc: 165, minTitle: 25, expectedSchemas: ['CollectionPage', 'BreadcrumbList'] },
];

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function extractMetadataBlock(src) {
  const m = src.match(/export\s+const\s+metadata(?:\s*:\s*Metadata)?\s*=[\s\S]*?(?=\n(?:const|function|export|type)\b)/);
  return m ? m[0] : '';
}

function extractMetaTitle(src) {
  const block = extractMetadataBlock(src);
  const m = block.match(/title:\s*\n?\s*(["`])([^"`]+)\1/);
  return m ? m[2] : null;
}

function extractMetaDescription(src) {
  const block = extractMetadataBlock(src);
  const m = block.match(/description:\s*\n?\s*(["`])([^"`]+)\1/);
  if (!m) return null;
  // Expand numeric template placeholders conservatively (3 digits) for length checks.
  return m[2].replace(/\$\{[^}]+\}/g, '100');
}

function detectedSchemas(src, usesMarketingTemplate) {
  const found = new Set();
  if (usesMarketingTemplate && /<MarketingPage\b/.test(src)) {
    if (/\bbreadcrumbs=\{/.test(src)) found.add('BreadcrumbList');
    if (/\bfaq=\{/.test(src)) found.add('FAQPage');
  }
  if (/application\/ld\+json/.test(src)) {
    if (/breadcrumbSchema\(/.test(src) || /"@type":\s*"BreadcrumbList"/.test(src)) found.add('BreadcrumbList');
    if (/faqSchema\(/.test(src) || /"@type":\s*"FAQPage"/.test(src)) found.add('FAQPage');
    if (/collectionPageSchema\(/.test(src) || /"@type":\s*"CollectionPage"/.test(src)) found.add('CollectionPage');
  }
  return found;
}

function findForbidden(src, regex, opts = {}) {
  const clean = stripComments(src);
  const hits = [];
  clean.split('\n').forEach((line, idx) => {
    const checkLine = opts.allowSlaLegalHref ? line.replace(/href="\/legal\/sla"/g, '') : line;
    const m = checkLine.match(regex);
    if (m) hits.push(`line ${idx + 1}: ${m[0]}`);
  });
  return hits;
}

describe('SEO Wave 2 metadata, JSON-LD, content depth, and copy-honesty ratchet', () => {
  for (const page of WAVE2_PAGES) {
    describe(`route ${page.route}`, () => {
      const src = fs.readFileSync(path.join(APP, page.file), 'utf8');

      it('declares contentMetadata canonical, non-short title, and bounded meta description (<= 165 chars)', () => {
        assert.match(src, new RegExp(`contentMetadata\\([\\s\\S]*?path:\\s*"${page.route.replace(/\//g, '\\/')}"`));
        const title = extractMetaTitle(src);
        assert.ok(title, `${page.route} missing metadata title`);
        assert.ok(title.length >= page.minTitle, `${page.route} title too short (${title.length} < ${page.minTitle}): "${title}"`);
        const desc = extractMetaDescription(src);
        assert.ok(desc, `${page.route} missing metadata description`);
        assert.ok(
          desc.length >= page.minDesc && desc.length <= page.maxDesc,
          `${page.route} description length ${desc.length} outside [${page.minDesc}, ${page.maxDesc}]: "${desc}"`,
        );
      });

      it(`emits required JSON-LD schemas (${page.expectedSchemas.join(', ')})`, () => {
        const found = detectedSchemas(src, Boolean(page.usesMarketingTemplate));
        for (const schemaType of page.expectedSchemas) {
          assert.ok(found.has(schemaType), `${page.route} missing JSON-LD ${schemaType}`);
        }
      });

      it('contains zero forbidden vendor names, open-source claims, or unbacked compliance/pentest claims', () => {
        assert.deepEqual(findForbidden(src, FORBIDDEN_VENDORS), [], `${page.route} leaked vendor name`);
        assert.deepEqual(findForbidden(src, FORBIDDEN_OPEN_SOURCE), [], `${page.route} leaked open-source claim`);
        assert.deepEqual(
          findForbidden(src, FORBIDDEN_CLAIMS, { allowSlaLegalHref: Boolean(page.allowSlaLegalHref) }),
          [],
          `${page.route} leaked unbacked enterprise/compliance/pentest claim`,
        );
      });
    });
  }

  it('/docs/baseline includes CI diff-gating adoption guidance, FAQ entries, and BreadcrumbList + FAQPage JSON-LD', () => {
    const src = fs.readFileSync(path.join(APP, 'docs', 'baseline', 'page.tsx'), 'utf8');
    assert.match(src, /<NonceScript[\s\S]*?application\/ld\+json/);
    assert.match(src, /breadcrumbSchema\(/);
    assert.match(src, /faqSchema\(BASELINE_FAQ\)/);
    assert.match(src, /CI diff gating and zero-debt adoption/);
    assert.match(src, /Frequently asked questions/);
  });

  it('/blog includes editorial research overview and links to core verification hubs', () => {
    const src = fs.readFileSync(path.join(APP, 'blog', 'page.tsx'), 'utf8');
    assert.match(src, /Engineering research/);
    for (const href of ['/precision', '/modules', '/enterprise', '/no-slop', '/packs', '/wp']) {
      assert.ok(src.includes(`href: "${href}"`), `/blog missing internal cluster link to ${href}`);
    }
  });

  it('control pair: detectors catch planted SEO/copy violations and pass clean fixtures', () => {
    const tooLong = extractMetaDescription(`export const metadata = contentMetadata({ title: "A valid enterprise title here", description: "${'x'.repeat(180)}", path: "/status" });\nexport default function P() {}`);
    assert.ok(tooLong && tooLong.length > 165);

    const tooShortTitle = extractMetaTitle('export const metadata = contentMetadata({ title: "GateTest Status", description: "desc", path: "/status" });\nexport default function P() {}');
    assert.ok(tooShortTitle && tooShortTitle.length < 25);

    assert.equal(detectedSchemas('<main>No JSON-LD here</main>', false).size, 0);
    assert.equal(findForbidden('<p>Built with Claude on Cloudflare and Vercel</p>', FORBIDDEN_VENDORS).length, 1);
    assert.equal(findForbidden('<p>Free and open-source MIT License scanner</p>', FORBIDDEN_OPEN_SOURCE).length, 1);
    assert.equal(findForbidden('<p>SOC 2 certified penetration testing with 99.9% SLA</p>', FORBIDDEN_CLAIMS).length, 1);
    assert.equal(findForbidden('<p>Deterministic static analysis with three-state honesty.</p>', FORBIDDEN_VENDORS).length, 0);
    assert.equal(findForbidden('<p>Proprietary commercial verification engine.</p>', FORBIDDEN_OPEN_SOURCE).length, 0);
    assert.equal(findForbidden('<p>Published precision on pinned third-party repositories.</p>', FORBIDDEN_CLAIMS).length, 0);
  });
});
