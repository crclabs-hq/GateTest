'use strict';

const { test } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const caddyfile = fs.readFileSync(path.join(__dirname, '..', 'infra', 'caddy', 'Caddyfile'), 'utf8');
const BOUGHT = ['gatetest.dev', 'gatetest.app'];

// Returns the body of the top-level site block whose address list is `addr`.
function siteBlocks(text) {
  const blocks = [];
  const lines = text.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const m = /^([^\s#(].*?)\s*\{\s*$/.exec(lines[i]);
    if (!m) continue;
    let depth = 1; const body = [];
    for (i++; i < lines.length && depth > 0; i++) {
      depth += (lines[i].match(/\{/g) || []).length - (lines[i].match(/\}/g) || []).length;
      if (depth > 0) body.push(lines[i]);
    }
    i--;
    blocks.push({ addrs: m[1].split(',').map((a) => a.trim()).filter(Boolean), body: body.join('\n') });
  }
  return blocks;
}

const blocks = siteBlocks(caddyfile);

for (const domain of BOUGHT) {
  for (const host of [domain, `www.${domain}`]) {
    test(`${host} 301s to the canonical host, path and query kept`, () => {
      const b = blocks.find((x) => x.addrs.includes(host));
      assert.ok(b, `no site block for ${host}`);
      assert.match(b.body, /^\s*redir https:\/\/\{\$SITE_HOST\}\{uri\} permanent\s*$/m);
      assert.doesNotMatch(b.body, /reverse_proxy/, 'a redirect host must never proxy the app');
    });
  }
}

test('control: the canonical site block is not a redirect and the parser sees it', () => {
  const canon = blocks.find((x) => x.addrs.includes('{$SITE_HOST}'));
  assert.ok(canon, 'canonical block missing: parser would be blind');
  assert.doesNotMatch(canon.body, /redir /);
  assert.ok(!BOUGHT.some((d) => canon.addrs.includes(d)));
});

test('control: gatetest.ai has no site block here (one definition, the generated legacy-sites file)', () => {
  assert.ok(!blocks.some((x) => x.addrs.some((a) => /(^|\.)gatetest\.ai$/.test(a))), 'duplicate gatetest.ai site address');
  assert.match(caddyfile, /import \/etc\/caddy\/legacy-sites\/\*\.caddy/);
});

test('owner queue lists the DNS step for the bought domains', () => {
  const q = JSON.parse(fs.readFileSync(path.join(__dirname, '..', 'docs', 'ops', 'blocking-on-craig.json'), 'utf8'));
  const item = q.items.find((i) => i.id === 'dns-bought-domains-301');
  assert.ok(item && item.done === false);
  for (const d of BOUGHT) assert.ok(`${item.title} ${item.where}`.includes(d), d);
  assert.match(item.step, /A record/);
  assert.match(item.step, /AAAA/);
});
