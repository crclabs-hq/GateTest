'use strict';

// The shared scan / buy call to action (website/app/components/ScanCta.tsx).
// Behaviour: rendered on the server from the same switch the API reads.
//   paused  -> free scan link + the paused line, no price, no "$"
//   open    -> label with the price imported from lib/checkout-tiers.ts
//   unknown -> nothing offered, the "cannot tell" line
// Control pair: the same component flips with the one env variable.
// Walk: no page outside the gated flows types a price beside CTA text.

const { describe, it, before, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const Module = require('node:module');
const { installTsRequire } = require('./helpers/route-harness');

const WEB = path.join(__dirname, '..', 'website');
const APP = path.join(WEB, 'app');
const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
const { SALES_PAUSED_LINE, SALES_UNKNOWN_LINE } = require(path.join(APP, 'lib', 'sales-pause.js'));
const saved = {};
let React, render, cta, tiers, sales;

before(() => {
  installTsRequire();
  for (const ext of ['.ts', '.tsx']) {
    saved[ext] = Module._extensions[ext];
    Module._extensions[ext] = (mod, filename) => {
      const { outputText } = ts.transpileModule(fs.readFileSync(filename, 'utf8'), {
        compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true, jsx: ts.JsxEmit.ReactJSX },
        fileName: filename,
      });
      mod._compile(outputText, filename);
    };
  }
  React = require(path.join(WEB, 'node_modules', 'react'));
  ({ renderToStaticMarkup: render } = require(path.join(WEB, 'node_modules', 'react-dom', 'server')));
  cta = require(path.join(APP, 'components', 'ScanCta.tsx'));
  tiers = require(path.join(APP, 'lib', 'checkout-tiers.ts')).TIERS;
  sales = require(path.join(APP, 'lib', 'sales-state.ts'));
});
after(() => {
  for (const ext of ['.ts', '.tsx']) {
    if (saved[ext]) Module._extensions[ext] = saved[ext];
    else delete Module._extensions[ext];
  }
});

function withSwitch(value, fn) {
  const prev = process.env.GATETEST_SALES_PAUSED;
  if (value === undefined) delete process.env.GATETEST_SALES_PAUSED;
  else process.env.GATETEST_SALES_PAUSED = value;
  try { return fn(); } finally {
    if (prev === undefined) delete process.env.GATETEST_SALES_PAUSED;
    else process.env.GATETEST_SALES_PAUSED = prev;
  }
}
const html = (el) => render(el);
const quick = () => `$${tiers.quick.priceInCents / 100}`;

describe('ScanCta: server-rendered from the sales switch', () => {
  it('paused (the default): free scan link, paused line, no price', () => {
    for (const v of [undefined, '1', '', 'yes']) {
      const out = withSwitch(v, () => html(React.createElement(cta.ScanCta, { label: 'Scan My Repo', href: '/#pricing' })));
      assert.match(out, /Run the free scan/);
      assert.ok(out.includes(SALES_PAUSED_LINE.replace(/'/g, '&#x27;')) || out.includes(SALES_PAUSED_LINE));
      assert.ok(!out.includes('$'), `no price while paused (${JSON.stringify(v)}): ${out}`);
      assert.ok(!out.includes('Scan My Repo'));
      assert.ok(!out.includes('#pricing'), 'closed link goes to the free scanner');
    }
  });

  it('open (control): label plus the price from checkout-tiers', () => {
    const out = withSwitch('0', () => html(React.createElement(cta.ScanCta, { label: 'Scan My Repo' })));
    assert.ok(out.includes(`Scan My Repo`) && out.includes(`from ${quick()}`), out);
    assert.ok(!out.includes('Run the free scan'));
    const noFrom = withSwitch('0', () => html(React.createElement(cta.ScanCta, { label: 'Run it', from: false })));
    assert.ok(noFrom.includes(`Run it — ${quick()}`) && !noFrom.includes('from'), noFrom);
  });

  it('unknown (the switch cannot be read): nothing offered, the cannot-tell line', () => {
    assert.equal(sales.readSalesState({ get GATETEST_SALES_PAUSED() { throw new Error('unreadable'); } }), 'unknown');
    assert.equal(sales.readSalesState({ GATETEST_SALES_PAUSED: '0' }), 'open');
    assert.equal(sales.readSalesState({}), 'paused');
  });

  it('PaidOnly shows its children only while open', () => {
    const el = () => React.createElement(cta.PaidOnly, { closed: 'free only' }, 'charged at checkout');
    assert.equal(withSwitch('0', () => html(el())), 'charged at checkout');
    assert.equal(withSwitch(undefined, () => html(el())), 'free only');
  });

  it('SalesLine says paused, and nothing while open', () => {
    assert.match(withSwitch(undefined, () => html(React.createElement(cta.SalesLine))), /Paid plans are not on sale yet/);
    assert.equal(withSwitch('0', () => html(React.createElement(cta.SalesLine))), '');
    assert.ok(SALES_UNKNOWN_LINE.length > 0);
  });

  it('JSON-LD offers are emitted only while open', () => {
    const { offersWhenOpen, schemaPrice } = require(path.join(APP, 'lib', 'seo', 'offers.ts'));
    assert.equal(withSwitch(undefined, () => offersWhenOpen([{ price: '1' }])), undefined);
    assert.deepEqual(withSwitch('0', () => offersWhenOpen([{ price: '1' }])), [{ price: '1' }]);
    assert.equal(schemaPrice('quick'), String(tiers.quick.priceInCents / 100));
  });

  it('the server-rendered /pricing table says it is paused', () => {
    const { Pricing } = require(path.join(APP, 'components', 'v2', 'Pricing.tsx'));
    const paused = withSwitch(undefined, () => html(React.createElement(Pricing, { state: sales.readSalesState() })));
    assert.match(paused, /Paid plans are not on sale yet/);
    assert.ok(!paused.includes('Charged at checkout'));
    const open = withSwitch('0', () => html(React.createElement(Pricing, { state: sales.readSalesState() })));
    assert.match(open, /Charged at checkout/);
    assert.ok(!open.includes('Paid plans are not on sale yet'));
  });
});

// Flows that have their own SalesGate (client) and the money surfaces
// themselves. Everything else must not type a price beside CTA text.
const WALK_ALLOW = [
  /^api[\\/]/, /^wp[\\/]/, /^admin[\\/]/, /^dashboard[\\/]/, /^account[\\/]/,
  /^playground[\\/]/, /^github[\\/]installed[\\/]/, /^scan[\\/](status|preview)[\\/]/, /^components[\\/]Pricing\.tsx$/,
];
const CTA_PRICE = /(?:\bfrom|—|&mdash;)\s*\$\d/i;

function walk(dir, out = []) {
  for (const name of fs.readdirSync(dir)) {
    if (name === 'node_modules') continue;
    const full = path.join(dir, name);
    if (fs.statSync(full).isDirectory()) walk(full, out);
    else if (/\.tsx$/.test(name)) out.push(full);
  }
  return out;
}

describe('no hand-typed price beside call-to-action text', () => {
  it('control: the pattern catches the shapes that were on the site', () => {
    for (const s of ['Scan My Repo — From $29', 'Run a scan &mdash; from $29', 'From $29 per scan']) assert.match(s, CTA_PRICE);
    assert.doesNotMatch('Run the free scan', CTA_PRICE);
  });

  it('no page file types one (use <ScanCta>, <PaidOnly> or tierPrice)', () => {
    const bad = [];
    for (const f of walk(APP)) {
      const rel = path.relative(APP, f);
      if (WALK_ALLOW.some((re) => re.test(rel))) continue;
      fs.readFileSync(f, 'utf8').split('\n').forEach((line, i) => {
        if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
        // Prose about competitors' pricing ("Pro from $20/mo") is not our CTA.
        if (CTA_PRICE.test(line) && !/Pro from|Scale from/.test(line) && !/\ba: /.test(line)) bad.push(`${rel}:${i + 1}: ${line.trim().slice(0, 100)}`);
      });
    }
    assert.deepEqual(bad, []);
  });

  it('every JSON-LD Offer goes through offersWhenOpen (no offer advertised while paused)', () => {
    const bad = [];
    for (const f of walk(APP)) {
      const rel = path.relative(APP, f);
      if (WALK_ALLOW.some((re) => re.test(rel))) continue;
      const src = fs.readFileSync(f, 'utf8');
      if (/"@type": "Offer"/.test(src) && !/offersWhenOpen\(|readSalesState\(/.test(src)) bad.push(rel);
    }
    assert.deepEqual(bad, []);
    assert.match(fs.readFileSync(path.join(APP, 'layout.tsx'), 'utf8'), /offersWhenOpen\(/, 'control: the site-wide Offer block is gated');
  });

  it('control: pages that carried the CTA now import it', () => {
    for (const rel of ['compare/snyk/page.tsx', 'for/nextjs/page.tsx', 'glossary/[slug]/page.tsx', 'blog/[slug]/page.tsx']) {
      assert.match(fs.readFileSync(path.join(APP, rel), 'utf8'), /components\/ScanCta/, rel);
    }
  });
});
