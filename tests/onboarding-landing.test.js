'use strict';

// Onboarding PR 1b — the landing scan box (docs/onboarding-audit/05-synthesis.md
// §2, §3, §7). The browser journey is website/e2e/onboarding-landing-scan-box.spec.ts;
// this file pins the pure routing and the source-level switches so a
// regression fails the fast suite, not only the Playwright run.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const { heroTarget, HERO_EXAMPLES, REASONS } = require('../website/app/lib/hero-target.js');

describe('heroTarget: one box, two doors', () => {
  const repo = (input, owner, name) => {
    const t = heroTarget(input);
    assert.equal(t.kind, 'repo', `${input} -> ${JSON.stringify(t)}`);
    assert.equal(t.target, `https://github.com/${owner}/${name}`);
    assert.equal(t.href, `/playground?repo=${encodeURIComponent(t.target)}`);
  };
  const site = (input, url) => {
    const t = heroTarget(input);
    assert.equal(t.kind, 'site', `${input} -> ${JSON.stringify(t)}`);
    assert.equal(t.target, url);
    assert.equal(t.href, `/web?url=${encodeURIComponent(url)}`);
  };
  const refused = (input, code) => {
    const t = heroTarget(input);
    assert.equal(t.kind, 'invalid', `${input} -> ${JSON.stringify(t)}`);
    assert.equal(t.code, code);
    assert.equal(t.reason, REASONS[code]);
    assert.ok(!('href' in t), 'a refusal starts nothing');
  };

  it('a GitHub repository in any common spelling goes to /playground', () => {
    repo('expressjs/express', 'expressjs', 'express');
    repo('github.com/expressjs/express', 'expressjs', 'express');
    repo('https://github.com/expressjs/express', 'expressjs', 'express');
    repo('  https://www.github.com/expressjs/express.git  ', 'expressjs', 'express');
    repo('https://github.com/vercel/next.js/tree/canary/packages', 'vercel', 'next.js');
    repo('octocat/Hello-World/', 'octocat', 'Hello-World');
  });

  it('a website goes to /web, with https added when the scheme is missing', () => {
    site('https://example.com', 'https://example.com/');
    site('example.com', 'https://example.com/');
    site('http://example.com/blog?x=1', 'http://example.com/blog?x=1');
    // CONTROL: a dotted first segment is a host, never "owner/repo".
    site('example.com/blog', 'https://example.com/blog');
    // The home page of a git host is still a website.
    site('https://gluecron.com', 'https://gluecron.com/');
  });

  it('refuses what neither door can scan, with one sentence each', () => {
    refused('', 'empty');
    refused('   ', 'empty');
    refused('github.com/expressjs', 'repo-missing');
    refused('https://github.com', 'repo-missing');
    refused('https://gitlab.com/group/project', 'other-host');
    refused('ftp://example.com/file', 'scheme');
    refused('javascript:alert(1)', 'unparseable');
    refused('localhost:3000', 'not-public');
    refused('http://127.0.0.1/', 'not-public');
    refused('http://[::1]/', 'not-public');
  });

  it('every example chip is a public target that starts a scan (repo first, then a site)', () => {
    assert.deepEqual(HERO_EXAMPLES.map((e) => heroTarget(e).kind), ['repo', 'site']);
    assert.ok(HERO_EXAMPLES.includes('expressjs/express'));
  });
});

describe('landing switches', () => {
  it('the header Sign in goes to /login, and Pricing is shown only while sales are open', () => {
    const nav = read('website/app/components/site-nav.ts');
    assert.match(nav, /signIn: \{ label: "Sign in", href: "\/login" \}/);
    assert.match(nav, /\{ label: "Pricing", href: "\/pricing", salesOnly: true \}/);
    const navbar = read('website/app/components/Navbar.tsx');
    assert.match(navbar, /NAV_LINKS\.filter\(\(l\) => !l\.salesOnly \|\| sales\?\.paused === false\)/);
    assert.doesNotMatch(navbar, /\{NAV_LINKS\.map/, 'every rendered list goes through the sales filter');
  });

  it('distribution.actionPublic gates the Action row and the footer repository links', () => {
    const dist = read('website/app/lib/distribution.ts');
    assert.match(dist, /export const distribution: \{ readonly actionPublic: boolean \} = \{ actionPublic: false \};/);
    const runs = read('website/app/preview/_components/Runs.tsx');
    assert.match(runs, /r\.where !== "GitHub Action" \|\| distribution\.actionPublic/);
    assert.doesNotMatch(runs, /"uses: crclabs-hq|marketplace\/actions/, 'the Action strings come from distribution.ts');
    const footer = read('website/app/components/Footer.tsx');
    const gate = footer.indexOf('{distribution.actionPublic && (');
    assert.ok(gate > 0, 'the Resources column is behind the flag');
    for (const m of footer.matchAll(/github\.com\/crclabs-hq\/GateTest/g)) {
      assert.ok(m.index > gate && m.index < footer.indexOf(')}', gate), 'a repository link outside the flag');
    }
  });

  it('the dead hero files are gone and nothing imports them', () => {
    for (const rel of ['website/app/components/Hero.tsx', 'website/app/components/HeroScanTabs.tsx']) {
      assert.ok(!fs.existsSync(path.join(ROOT, rel)), `${rel} still exists`);
    }
  });

  it('StateGlyph prints a word for every state and uses no hue of its own', () => {
    const src = read('website/app/components/StateGlyph.tsx');
    const states = [...src.matchAll(/^\s*\| "([a-zA-Z]+)"/gm)].map((m) => m[1]);
    assert.ok(states.length >= 9, `states: ${states}`);
    for (const s of states) assert.match(src, new RegExp(`\\b${s}: "[a-z ]+"`), `no word for ${s}`);
    assert.doesNotMatch(src, /#[0-9a-f]{3,8}\b|rgb\(|hsl\(|(red|orange|amber|yellow|green|emerald|lime)-\d{2,3}/i);
  });
});
