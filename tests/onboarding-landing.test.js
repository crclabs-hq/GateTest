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

  it('the sample report and the Action surface read the flag at their one definition', () => {
    const report = read('website/app/lib/sample-report.ts');
    assert.match(report, /export const SAMPLE_REPORT_LINK: string \| null = distribution\.actionPublic \? SAMPLE_REPORT_URL : null;/);
    const dist = read('website/app/lib/distribution.ts');
    assert.match(dist, /export const SURFACES: Surface\[\] = ALL_SURFACES\.filter\(\(s\) => s\.id !== "action" \|\| distribution\.actionPublic\);/);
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

// Onboarding PR 1a (shipped inside 1b, #995): while distribution.actionPublic
// is false, nothing a visitor can reach links or prints a path into the
// private repository. The browser proof is
// website/e2e/onboarding-private-links-hidden.spec.ts; this is the tripwire for
// a NEW file that adds such a link without the flag. Both read the known
// private routes from ONE fixture list (Doctrine #4).
describe('private-repository links read distribution.actionPublic', () => {
  const { PRIVATE_ROUTES, privateRoutesIn } = require('../website/e2e/fixtures/private-routes.cjs');
  const isPrivateRef = (src) => privateRoutesIn(src).length > 0;
  const GATED_EXPORT = /\b(?:SOURCE_REPO_URL|INSTALL_SCRIPT_CMD|ACTION_USES|GITHUB_ACTION_MARKETPLACE_URL)\b/;
  // Each reason says why the reference never reaches a visitor. A page another
  // PR was about to fix leaves this list when that PR merges: #997 cleared
  // quickstart/page.tsx and github/setup/page.tsx (2026-10-11), so a curl or
  // Marketplace line coming back to either one now fails.
  const EXEMPT = {
    'components/HomeSelfScan.tsx': 'dead component: nothing imports it (asserted below)',
    'lib/trainers/hacker-news-monitor.js': 'admin-only draft marked "DO NOT POST", reviewed by Craig; never rendered on the site',
  };

  /** Files that reference the private repository (or import a gated export) without reading the flag. */
  function offenders(files) {
    const out = [];
    for (const [rel, src] of Object.entries(files)) {
      if (rel in EXEMPT) continue;
      const refs = isPrivateRef(src) || (rel !== 'lib/distribution.ts' && GATED_EXPORT.test(src));
      if (refs && !src.includes('distribution.actionPublic')) out.push(rel);
      if (rel !== 'lib/sample-report.ts' && /\bSAMPLE_REPORT_URL\b/.test(src)) out.push(`${rel} (imports SAMPLE_REPORT_URL, not SAMPLE_REPORT_LINK)`);
    }
    return out;
  }

  const APP = path.join(ROOT, 'website', 'app');
  const walk = (dir) => fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? (e.name === 'node_modules' ? [] : walk(path.join(dir, e.name))) : [path.join(dir, e.name)]);
  const files = Object.fromEntries(walk(APP)
    .filter((f) => /\.(?:tsx?|m?js|cjs)$/.test(f))
    .map((f) => [path.relative(APP, f).split(path.sep).join('/'), fs.readFileSync(f, 'utf8')]));

  it('CONTROL: an ungated link, an ungated gated-export import and a raw sample-report import are each caught', () => {
    assert.deepEqual(offenders({
      'a.tsx': '<a href="https://github.com/crclabs-hq/GateTest/issues">Issues</a>',
      'b.tsx': 'import { INSTALL_SCRIPT_CMD } from "@/app/lib/distribution";',
      'c.tsx': 'const x = "- uses: crclabs-hq/GateTest@v1";',
      'd.tsx': 'import { SAMPLE_REPORT_URL } from "@/app/lib/sample-report"; distribution.actionPublic;',
      'e.tsx': '{distribution.actionPublic && <a href="https://github.com/marketplace/actions/gatetest-quality-gate">x</a>}',
      'f.tsx': 'fetch("https://github.com/crclabs-hq/gatetest-arena")', // a different, public repository
    }), ['a.tsx', 'b.tsx', 'c.tsx', 'd.tsx (imports SAMPLE_REPORT_URL, not SAMPLE_REPORT_LINK)']);
  });

  it('every file under website/app that links into the private repository reads the flag, or is exempt with a reason', () => {
    assert.ok(Object.keys(files).length > 300, 'the walk found the app');
    assert.deepEqual(offenders(files), []);
  });

  it('every exemption names a file that exists and still references the private repository', () => {
    for (const rel of Object.keys(EXEMPT)) {
      assert.ok(rel in files, `${rel} is exempt but does not exist: drop the entry`);
      assert.ok(isPrivateRef(files[rel]), `${rel} is exempt but no longer references the private repository: drop the entry`);
    }
  });

  it('the fixture list knows every private URL the site defines, and names the sample report', () => {
    // A constant pointing at a new private path (a second repository, a
    // renamed workflow) must join the fixture, or neither this tripwire nor
    // the browser proof can see it.
    const CONSTANTS = ['ACTION_USES', 'GITHUB_ACTION_MARKETPLACE_URL', 'INSTALL_SCRIPT_CMD', 'SAMPLE_REPORT_URL', 'SOURCE_REPO_URL'];
    const src = read('website/app/lib/distribution.ts') + read('website/app/lib/sample-report.ts');
    const value = (name) => {
      const m = new RegExp(`^export const ${name}(?::[^=]+)?\\s*=\\s*"([^"]+)"`, 'm').exec(src);
      assert.ok(m, `${name} is not a string literal in distribution.ts or sample-report.ts`);
      return m[1];
    };
    for (const name of CONSTANTS) assert.ok(isPrivateRef(value(name)), `${name} (${value(name)}) matches no known private route`);
    assert.ok(privateRoutesIn(value('SAMPLE_REPORT_URL')).includes('sample-report'), 'the sample report is a named route in the fixture');
    for (const r of PRIVATE_ROUTES) assert.ok(privateRoutesIn(r.example).includes(r.id), `${r.id} does not match its own example`);
    assert.deepEqual(privateRoutesIn('https://github.com/apps/gatetest-hq/installations/new'), [], 'the public App is not a private route');
    assert.deepEqual(privateRoutesIn('https://github.com/crclabs-hq/gatetest-arena'), [], 'a public sibling repository is not a private route');
  });

  it('the dead component exemption stays true: nothing imports HomeSelfScan', () => {
    const importers = Object.entries(files).filter(([, src]) => /from\s+["'][^"']*HomeSelfScan["']/.test(src)).map(([rel]) => rel);
    assert.deepEqual(importers, []);
  });
});

// Merjax leads the hero's host chooser (Craig 2026-11-24). Only what works is
// offered: a Merjax repository is looked up as a score (/score/...?host=merjax.com);
// the hosted free scan still reads GitHub only, and the GitHub path is unchanged.
describe('heroTargetFor: Merjax first, GitHub unchanged', () => {
  const { heroTargetFor } = require('../website/app/lib/hero-target.js');

  it('a Merjax address in any spelling reaches the score page of that repository', () => {
    for (const input of ['merjax.com/ccantynz/gatetest', 'https://merjax.com/ccantynz/gatetest', 'https://www.merjax.com/ccantynz/gatetest.git',
      'https://merjax.com/ccantynz/gatetest/pull/3', 'https://gluecron.com/ccantynz/gatetest']) { // retired-ok: legacy host URL still accepted
      const t = heroTargetFor(input, 'github');
      assert.equal(t.kind, 'merjax-score', input);
      assert.equal(t.target, 'https://merjax.com/ccantynz/gatetest');
      assert.equal(t.href, '/score/ccantynz/gatetest?host=merjax.com');
    }
  });

  it('bare owner/repo follows the chosen host: Merjax -> score page, GitHub -> the free scan', () => {
    assert.equal(heroTargetFor('acme/widgets', 'merjax').href, '/score/acme/widgets?host=merjax.com');
    const gh = heroTargetFor('acme/widgets', 'github');
    assert.equal(gh.kind, 'repo');
    assert.equal(gh.href, `/playground?repo=${encodeURIComponent('https://github.com/acme/widgets')}`);
    assert.deepEqual(heroTargetFor('acme/widgets'), gh, 'GitHub is the default host');
  });

  it('the GitHub and website paths are byte-for-byte heroTarget, whichever host is chosen', () => {
    for (const input of ['github.com/expressjs/express', 'https://example.com', 'https://gitlab.com/a/b', '', 'localhost:3000']) {
      for (const host of ['merjax', 'github']) assert.deepEqual(heroTargetFor(input, host), heroTarget(input), `${input} / ${host}`);
    }
  });

  it('a malformed Merjax address starts nothing and says why', () => {
    for (const input of ['merjax.com/a', 'merjax.com/ccantynz', 'merjax.com/a/b/c', 'https://merjax.com/a b/c']) {
      const t = heroTargetFor(input, 'merjax');
      assert.equal(t.kind, 'invalid', input);
      assert.ok(t.reason.length > 0 && !('href' in t));
    }
  });

  it('control: heroTarget still refuses Merjax, because /playground cannot scan it', () => {
    assert.equal(heroTarget('https://merjax.com/a/b').code, 'other-host');
  });

  it('the hero form wires the chooser: Merjax listed first, Connect Merjax beside the GitHub App, no old host name', () => {
    const src = read('website/app/components/HeroScan.tsx');
    assert.ok(src.indexOf('id: "merjax"') < src.indexOf('id: "github"'), 'Merjax is first in the chooser');
    assert.match(src, /heroTargetFor\(value, host\)/);
    assert.ok(src.indexOf('>Connect Merjax<') < src.indexOf('>Install the GitHub App<'), 'Connect Merjax leads the install row');
    assert.match(src, /GLUECRON_DOOR_PATH/); // retired-ok: compatibility constant name
    assert.ok(!/gluecron\.com|Gluecron/.test(src.replace(/GLUECRON_DOOR\w*/g, '')), 'copy says Merjax'); // retired-ok: the old name is what this asserts absent
  });
});
