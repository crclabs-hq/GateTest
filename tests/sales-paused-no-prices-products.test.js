'use strict';
/**
 * /mcp and /stack name no "$" price while sales are not open
 * (GATETEST_SALES_PAUSED unset): page markup, FAQ JSON-LD and the page
 * metadata. Control: with GATETEST_SALES_PAUSED=0 /mcp states its price from
 * the one tier table. /stack never states another product's price.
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
  '@/app/lib/seo/NonceScript': { NonceScript: (p) => React.createElement('script', p) },
};

const PRICE = /\$\d/;
let saved;
before(() => { saved = process.env.GATETEST_SALES_PAUSED; });
after(() => { if (saved === undefined) delete process.env.GATETEST_SALES_PAUSED; else process.env.GATETEST_SALES_PAUSED = saved; });

const mcp = loadTsTree('app/mcp/page.tsx', mocks);
const stack = loadTsTree('app/stack/page.tsx', mocks);
const everything = (page) => renderToStaticMarkup(page.default()) + '\n' + JSON.stringify(page.generateMetadata ? page.generateMetadata() : page.metadata);

describe('/mcp and /stack with sales not open', () => {
  it('/mcp: no "$" in markup, JSON-LD or metadata with the switch unset', () => {
    delete process.env.GATETEST_SALES_PAUSED;
    const out = everything(mcp);
    assert.ok(out.includes('application/ld+json') && out.includes('"title"'), 'control: markup, JSON-LD and metadata are all in what is checked');
    assert.ok(!PRICE.test(out), `price leaked: ${out.match(/.{40}\$\d.{20}/)?.[0]}`);
  });
  it('control: /mcp states the hosted price with GATETEST_SALES_PAUSED=0', () => {
    process.env.GATETEST_SALES_PAUSED = '0';
    assert.match(everything(mcp), /\$\d+\/mo/);
  });
  it('/stack names no price in either state', () => {
    for (const v of [undefined, '0']) {
      if (v === undefined) delete process.env.GATETEST_SALES_PAUSED; else process.env.GATETEST_SALES_PAUSED = v;
      const out = renderToStaticMarkup(stack.default());
      assert.ok(out.length > 2000, 'control: /stack rendered');
      assert.ok(!/\$\d+\/mo/.test(out), 'no other product price');
    }
  });
});
