'use strict';
/**
 * While sales are not open (GATETEST_SALES_PAUSED unset: production) a public
 * page renders no "$" price anywhere, FAQ text and JSON-LD included. Control:
 * with GATETEST_SALES_PAUSED=0 the same pages do render prices, from the one
 * tier table. Pages are rendered for real (react-dom/server).
 */
const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { loadTsTree } = require('./helpers/load-ts-tree');
const { WEB } = require('./helpers/load-ts-route');

const React = require(path.join(WEB, 'node_modules', 'react'));
const { renderToStaticMarkup } = require(path.join(WEB, 'node_modules', 'react-dom', 'server'));

const mocks = {
  'next/link': { __esModule: true, default: ({ href, children, ...r }) => React.createElement('a', { href, ...r }, children) },
  'next/navigation': { notFound: () => { throw new Error('notFound'); }, usePathname: () => '/', useRouter: () => ({}) },
  'next/headers': { headers: async () => new Map() },
  './marketing.css': {},
  '@/app/lib/seo/NonceScript': { NonceScript: (p) => React.createElement('script', p) },
};

const PRICE = /\$\d/;
let saved;
before(() => { saved = process.env.GATETEST_SALES_PAUSED; });
after(() => { if (saved === undefined) delete process.env.GATETEST_SALES_PAUSED; else process.env.GATETEST_SALES_PAUSED = saved; });

const modulePage = loadTsTree('app/modules/[slug]/page.tsx', mocks);
const { getAllModuleSlugs } = loadTsTree('app/components/howitworks/module-slugs.ts');
const renderModule = async (slug) => renderToStaticMarkup(await modulePage.default({ params: Promise.resolve({ slug }) }));
const SLUGS = getAllModuleSlugs();

describe('module pages carry no price while sales are not open', () => {
  it('every module page: no "$" in the markup or the JSON-LD with the switch unset', async () => {
    delete process.env.GATETEST_SALES_PAUSED;
    assert.ok(SLUGS.length >= 100, 'control: the registry lists the modules');
    for (const slug of SLUGS) {
      const html = await renderModule(slug);
      assert.ok(html.length > 2000, `control: ${slug} really rendered`);
      assert.ok(html.includes('application/ld+json'), `control: ${slug} JSON-LD is in the markup checked`);
      assert.ok(!PRICE.test(html), `${slug}: price leaked: ${html.match(/.{40}\$\d.{20}/)?.[0]}`);
    }
  });
  it('control: with GATETEST_SALES_PAUSED=0 module pages do state tier prices', async () => {
    process.env.GATETEST_SALES_PAUSED = '0';
    let hits = 0;
    for (const slug of SLUGS) if (PRICE.test(await renderModule(slug))) hits++;
    assert.ok(hits >= 100, `open state prices the tiers on most pages (${hits})`);
  });
});
