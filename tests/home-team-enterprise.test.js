'use strict';

// The home page's "Wherever you are, you are on the team" section, the
// enterprise band and "Follow the build" (Craig 2026-11-24). Every claim they
// make is pinned to the code that proves it, and the claims that are NOT built
// (SSO, an SLA, SOC 2, logos, customer counts, prices) must stay out.
// Doctrine 3: the banned-claim detector is shown catching its shapes first.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const ROOT = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const HOME = 'website/app/components/home';
const FILES = ['HomeTeam.tsx', 'HomeEnterprise.tsx', 'HomeFollow.tsx'];
const SRC = Object.fromEntries(FILES.map((f) => [f, read(`${HOME}/${f}`)]));

/** What a visitor reads: JSX text and string literals, comments removed. */
function visible(src) {
  return src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}
const UNBUILT = /\bSSO\b|single sign-on|\bSLA\b|SOC ?2|trusted by|\d[\d,]*\s+(customers|companies|teams|users)\b|\$\s?\d|\bper month\b|\/mo\b|HIPAA[- ]compliant|ISO 27001 certified/i;

describe('home team, enterprise and follow sections', () => {
  it('control: the unbuilt-claim detector catches its shapes and leaves the true copy quiet', () => {
    for (const bad of ['SOC 2 Type II', 'Enterprise SSO', 'a 99.9% SLA', 'Trusted by 500 companies', '$49/mo', '120 customers']) {
      assert.match(bad, UNBUILT, bad);
    }
    for (const ok of ['org-flat, never per seat', 'filed under OWASP Top 10 and CIS Controls v8', 'Terms are agreed per deal.']) {
      assert.doesNotMatch(ok, UNBUILT, ok);
    }
  });

  it('none of the three sections makes an unbuilt claim', () => {
    for (const [f, src] of Object.entries(SRC)) assert.doesNotMatch(visible(src), UNBUILT, f);
  });

  it('names no AI vendor, model, server host or infrastructure vendor', () => {
    const banned = /claude|anthropic|opus|sonnet|fable|vultr|cloudflare|neon\b|resend|postgres|hetzner|aws\b|digitalocean|caddy|systemd|ANTHROPIC_API_KEY/i;
    for (const [f, src] of Object.entries(SRC)) assert.doesNotMatch(visible(src), banned, f);
  });

  it('imports its figures: the command, the tool count, the support address and the proof', () => {
    assert.match(SRC['HomeTeam.tsx'], /import \{ CLI_QUICK_COMMAND \} from "\.\.\/\.\.\/lib\/distribution"/);
    assert.match(SRC['HomeTeam.tsx'], /import \{ TOOL_COUNT \} from "\.\.\/\.\.\/mcp\/tools-data"/);
    assert.match(SRC['HomeTeam.tsx'], /proof\.scan\.blockingLine/);
    assert.match(SRC['HomeEnterprise.tsx'], /import \{ SUPPORT_EMAIL \} from "\.\.\/\.\.\/lib\/site-url"/);
    assert.doesNotMatch(visible(SRC['HomeTeam.tsx']), /\b24 tools\b/);
  });

  it('each enterprise claim is backed by the engine: --compliance, verify-report, --diff, bring-your-own-key, three-state "not checked"', () => {
    const cli = read('bin/gatetest.js');
    assert.match(cli, /--compliance\s+Write the compliance evidence pack/);
    assert.match(cli, /verify-report <file>/);
    assert.match(cli, /--diff\s+Only scan git-changed files/);
    assert.match(cli, /YOUR OWN ANTHROPIC_API_KEY/);
    assert.match(cli, /"not checked"/);
    assert.match(read('src/core/report-provenance.js'), /GATETEST_REPORT_SIGNING_KEY/);
    assert.match(read('website/app/lib/ciso-report-generator.js'), /CIS Controls v8/);
  });

  it('the follow section uses mechanisms that exist: the pentest notify topic, the changelog route, the npm URL', () => {
    assert.match(SRC['HomeFollow.tsx'], /topic="pentest"/);
    assert.match(read('website/app/lib/notify-store.js'), /VALID_TOPICS = new Set\(\[[^\]]*'pentest'/);
    assert.ok(fs.existsSync(path.join(ROOT, 'website/app/changelog/page.tsx')));
    assert.match(SRC['HomeFollow.tsx'], /NPM_CLI_URL/);
  });

  it('page.tsx renders all three, in the order team, enterprise band, follow', () => {
    const page = read('website/app/page.tsx');
    const at = (t) => page.indexOf(`<${t} />`);
    assert.ok(at('HomeProducts') < at('HomeTeam'));
    assert.ok(at('HomeCorpus') < at('HomeEnterprise') && at('HomeEnterprise') < at('HomeComing'));
    assert.ok(at('HomeComing') < at('HomeFollow') && at('HomeFollow') < at('HomePricing'));
  });
});
