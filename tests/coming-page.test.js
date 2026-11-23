'use strict';

// /coming ("Coming next") pins: the six anchors exist, every item carries an
// honest status (never shipped), the follow mechanism is one /api/notify
// really accepts, and the page is in the sitemap discovery.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const WEB = path.join(__dirname, '..', 'website');
const DIR = path.join(WEB, 'app', 'coming');
const read = (f) => fs.readFileSync(path.join(DIR, f), 'utf8');

const ANCHORS = ['pen-testing', 'exploit-proof', 'detonation', 'server-shield', 'threat-intel', 'assurance-modes'];

function parseItems() {
  const src = read('coming-items.ts');
  const body = src.slice(src.indexOf('COMING_ITEMS'), src.indexOf('export interface ShippedItem'));
  const blocks = body.split(/\n  \{\n/).slice(1);
  return blocks.map((b) => ({
    id: /id: "([^"]+)"/.exec(b)?.[1],
    status: /status: "([^"]+)"/.exec(b)?.[1],
    text: b,
  }));
}

describe('/coming page', () => {
  const items = parseItems();

  it('pins the six anchors, in order', () => {
    assert.deepEqual(items.map((i) => i.id), ANCHORS);
  });

  it('labels every item with a planned status and never as shipped', () => {
    const allowed = new Set(['In design', 'In build', 'Planned, not scheduled']);
    for (const i of items) {
      assert.ok(allowed.has(i.status), `${i.id} has status ${i.status}`);
      assert.doesNotMatch(i.status, /ship|live|available|released|done/i);
    }
    // control: the shipped strip is a separate list and is not an item
    assert.ok(read('coming-items.ts').includes('SHIPPED_RECENTLY'));
  });

  it('describes the designs as will, with no date, price or vendor', () => {
    for (const i of items) {
      const will = /will: \[([\s\S]*?)\n    \],/.exec(i.text)[1];
      assert.match(will, /\bwill\b/, `${i.id} says what it will do`);
      assert.doesNotMatch(will, /\$\d|\bUSD\b|\b20\d\d-\d\d-\d\d\b|\bper month\b/i, `${i.id} has no price or date`);
    }
    const all = read('coming-items.ts') + read('page.tsx');
    assert.doesNotMatch(all, /anthropic|claude|openai|firecracker|tetragon|vultr|cloudflare|neon\b/i);
  });

  it('wires the page to the real anchors and a real follow mechanism', () => {
    const page = read('page.tsx');
    assert.match(page, /id=\{it\.id\}/);
    assert.match(page, /BreadcrumbList|breadcrumbSchema/);
    assert.match(page, /path: "\/coming"/);
    // every notify topic the page uses is one /api/notify accepts
    const topics = [...read('coming-items.ts').matchAll(/notifyTopic: "([^"]+)"/g)].map((m) => m[1]);
    assert.ok(topics.length >= 1);
    const store = fs.readFileSync(path.join(WEB, 'app', 'lib', 'notify-store.js'), 'utf8');
    const valid = /VALID_TOPICS = new Set\(\[([^\]]*)\]/.exec(store)[1];
    for (const t of topics) assert.ok(valid.includes(`'${t}'`), `notify topic ${t} is accepted by /api/notify`);
  });

  it('uses no colour literal in its stylesheet', () => {
    assert.doesNotMatch(read('coming.css'), /#[0-9a-fA-F]{3,8}\b|\brgba?\(|\bhsla?\(/);
  });

  it('is discovered for the sitemap', () => {
    const { sitemapStaticRoutes } = require(path.join(WEB, 'app', 'lib', 'seo', 'static-routes.js'));
    assert.ok(sitemapStaticRoutes().includes('/coming'));
  });
});
