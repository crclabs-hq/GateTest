'use strict';

/**
 * Permanent SEO structured-data, meta-description, and copy-honesty ratchet
 * for the six flagship/enterprise SEO pages:
 *   /web, /packs, /product/signed-reports, /playground, /no-slop, /enterprise.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.resolve(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');

const FORBIDDEN_VENDORS = /\b(claude|anthropic|opus|sonnet|fable|vultr|cloudflare|neon|resend|postgres|hetzner|aws|digitalocean|caddy|systemd|openai|gemini|vercel)\b/i;
const FORBIDDEN_OPEN_SOURCE = /\b(open[\s-]?source|mit\s+license|apache-2\.0|agpl|gpl|bsl|free\s+and\s+open)\b/i;
const FORBIDDEN_ENTERPRISE_CLAIMS = /\b(SOC\s?2|SSO|SLA|certified|trusted\s+by|pen(?:etration)?[- ]?test(?:ing|s)?)\b/i;

const PAGES = [
  {
    route: '/web',
    files: ['web/page.tsx'],
    metaFile: 'web/page.tsx',
    maxDesc: 160,
    minDesc: 145,
    expectedSchemas: ['BreadcrumbList', 'FAQPage'],
    usesMarketingTemplate: true,
  },
  {
    route: '/packs',
    files: ['packs/page.tsx'],
    metaFile: 'packs/page.tsx',
    maxDesc: 240,
    minDesc: 80,
    expectedSchemas: ['CollectionPage', 'BreadcrumbList', 'FAQPage'],
    usesMarketingTemplate: false,
  },
  {
    route: '/product/signed-reports',
    files: ['product/signed-reports/page.tsx'],
    metaFile: 'product/signed-reports/page.tsx',
    maxDesc: 240,
    minDesc: 80,
    expectedSchemas: ['BreadcrumbList', 'Product', 'FAQPage'],
    usesMarketingTemplate: false,
  },
  {
    route: '/playground',
    files: ['playground/layout.tsx', 'playground/_components/PlaygroundShowcase.tsx'],
    metaFile: 'playground/layout.tsx',
    maxDesc: 240,
    minDesc: 80,
    expectedSchemas: ['BreadcrumbList', 'FAQPage'],
    usesMarketingTemplate: false,
  },
  {
    route: '/no-slop',
    files: ['no-slop/page.tsx'],
    metaFile: 'no-slop/page.tsx',
    maxDesc: 240,
    minDesc: 80,
    expectedSchemas: ['BreadcrumbList', 'FAQPage'],
    usesMarketingTemplate: true,
  },
  {
    route: '/enterprise',
    files: ['enterprise/page.tsx'],
    metaFile: 'enterprise/page.tsx',
    maxDesc: 240,
    minDesc: 80,
    expectedSchemas: ['BreadcrumbList', 'FAQPage'],
    usesMarketingTemplate: true,
  },
];

function stripComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
}

function extractMetaDescription(src) {
  const metaMatch = src.match(/export\s+const\s+metadata[\s\S]*?(?=\n(?:const|function|export)\b)/);
  const block = metaMatch ? metaMatch[0] : src;
  const m = block.match(/description:\s*\n?\s*"([^"]+)"/);
  return m ? m[1] : null;
}

function hasCanonical(src, route) {
  const esc = route.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`canonical:\\s*siteUrl\\("${esc}"\\)`).test(src)
    || new RegExp(`contentMetadata\\([\\s\\S]*?path:\\s*"${esc}"`).test(src);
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
    if (/"@type":\s*"Product"/.test(src)) found.add('Product');
  }
  return found;
}

function findForbidden(src, regex) {
  const clean = stripComments(src);
  const hits = [];
  clean.split('\n').forEach((line, idx) => {
    const m = line.match(regex);
    if (m) hits.push(`line ${idx + 1}: ${m[0]}`);
  });
  return hits;
}

describe('flagship enterprise SEO ratchet (structured data, metadata, copy integrity)', () => {
  it('MarketingPage emits NonceScript BreadcrumbList and FAQPage JSON-LD', () => {
    const tpl = fs.readFileSync(path.join(APP, 'components', 'marketing', 'MarketingPage.tsx'), 'utf8');
    assert.match(tpl, /<NonceScript[\s\S]*?application\/ld\+json[\s\S]*?breadcrumbSchema\(breadcrumbs\)/);
    assert.match(tpl, /<NonceScript[\s\S]*?application\/ld\+json[\s\S]*?faqSchema\(faq\)/);
  });

  for (const page of PAGES) {
    describe(`route ${page.route}`, () => {
      const metaSrc = fs.readFileSync(path.join(APP, page.metaFile), 'utf8');
      const combinedSrc = page.files.map((f) => fs.readFileSync(path.join(APP, f), 'utf8')).join('\n');

      it('declares canonical metadata and a bounded meta description', () => {
        assert.ok(hasCanonical(metaSrc, page.route), `${page.route} missing canonical for ${page.route}`);
        const desc = extractMetaDescription(metaSrc);
        assert.ok(desc, `${page.route} missing metadata description`);
        assert.ok(
          desc.length >= page.minDesc && desc.length <= page.maxDesc,
          `${page.route} description length ${desc.length} outside [${page.minDesc}, ${page.maxDesc}]: "${desc}"`,
        );
      });

      it(`emits required JSON-LD schemas (${page.expectedSchemas.join(', ')})`, () => {
        const found = detectedSchemas(combinedSrc, page.usesMarketingTemplate);
        for (const schemaType of page.expectedSchemas) {
          assert.ok(found.has(schemaType), `${page.route} missing JSON-LD ${schemaType} (found: ${[...found].join(', ')})`);
        }
      });

      it('contains zero forbidden vendor names, open-source claims, or unbacked compliance/SLA claims', () => {
        assert.deepEqual(findForbidden(combinedSrc, FORBIDDEN_VENDORS), [], `${page.route} leaked vendor name`);
        assert.deepEqual(findForbidden(combinedSrc, FORBIDDEN_OPEN_SOURCE), [], `${page.route} leaked open-source claim`);
        assert.deepEqual(findForbidden(combinedSrc, FORBIDDEN_ENTERPRISE_CLAIMS), [], `${page.route} leaked unbacked enterprise/compliance claim`);
      });
    });
  }

  it('/product/signed-reports Product schema includes valid Offer gated by offersWhenOpen', () => {
    const src = fs.readFileSync(path.join(APP, 'product', 'signed-reports', 'page.tsx'), 'utf8');
    assert.match(src, /"@type":\s*"Product"/);
    assert.match(src, /offers:\s*offersWhenOpen\(\{\s*"@type":\s*"Offer",\s*price:\s*"0",\s*priceCurrency:\s*"USD",\s*availability:\s*"https:\/\/schema\.org\/InStock"\s*\}\)/);
  });

  it('/playground showcase uses npxCommand helper and adds no extra <nav> landmark', () => {
    const src = fs.readFileSync(path.join(APP, 'playground', '_components', 'PlaygroundShowcase.tsx'), 'utf8');
    assert.match(src, /import\s*\{[^}]*npxCommand[^}]*\}\s*from\s*"@\/app\/lib\/cli-invocation"/);
    assert.doesNotMatch(src, /npx\s+-p\s+@gatetest\/cli/);
    assert.doesNotMatch(src, /<nav\b/);
  });

  it('control pair: detectors catch planted violations and pass clean fixtures', () => {
    assert.equal(hasCanonical('export const metadata = { title: "x" };', '/web'), false);
    assert.equal(hasCanonical('export const metadata = { alternates: { canonical: siteUrl("/web") } };', '/web'), true);

    const longDesc = extractMetaDescription(`export const metadata = { description: "${'a'.repeat(260)}" };\nexport default function P() {}`);
    assert.ok(longDesc && longDesc.length > 240);

    assert.equal(detectedSchemas('<main>hello</main>', false).size, 0);
    assert.ok(detectedSchemas('<NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd([breadcrumbSchema([]), { "@type": "Product" }, faqSchema([])]) }} />', false).has('Product'));

    assert.equal(findForbidden('<p>Hosted on Vultr with Claude and Vercel</p>', FORBIDDEN_VENDORS).length, 1);
    assert.equal(findForbidden('<p>Our open-source MIT License scanner</p>', FORBIDDEN_OPEN_SOURCE).length, 1);
    assert.equal(findForbidden('<p>SOC 2 certified with 99.99% SLA</p>', FORBIDDEN_ENTERPRISE_CLAIMS).length, 1);
    assert.equal(findForbidden('<p>Proprietary deterministic static analysis with HMAC-SHA256 verification.</p>', FORBIDDEN_VENDORS).length, 0);
    assert.equal(findForbidden('<p>Proprietary deterministic static analysis with HMAC-SHA256 verification.</p>', FORBIDDEN_OPEN_SOURCE).length, 0);
  });
});
