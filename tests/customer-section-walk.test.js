'use strict';
/**
 * Pins for the defects found walking the signed-in customer section of the
 * live site (2026-11-21, 1440 wide). Source-level checks, the style of
 * tests/web-walk-fixes.test.js, because the pages are TSX; each block names
 * the defect and carries a control that must stay true beside the fix.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');
const app = (p) => read(`website/app/${p}`);

describe('1. /dashboard opens at the top: the support log scrolls itself, never the page', () => {
  const src = app('components/support/SupportConversation.tsx');
  it('does not call scrollIntoView (it scrolls every scrollable ancestor, the page included)', () => {
    const code = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
    assert.doesNotMatch(code, /scrollIntoView/);
  });
  it('follows the newest turn by setting scrollTop on its own log, only once there is a turn', () => {
    assert.match(src, /log\.scrollTop = log\.scrollHeight/);
    assert.match(src, /turns\.length > 0 \|\| busy/);
    assert.match(src, /<ul\s+ref=\{logRef\}/);
  });
});

describe('2. "From the same toolbox" cards are readable on the dark theme', () => {
  const src = app('components/SiblingProducts.tsx');
  it('uses the surface token, not a light literal under light-on-dark text', () => {
    assert.doesNotMatch(src, /\bbg-white\b/);
    assert.match(src, /bg-background-alt/);
  });
  it('takes each sibling tagline from the one footer definition (StackBar)', () => {
    assert.match(src, /import \{ STACK_PRODUCTS \} from "\.\/StackBar"/);
    assert.match(app('components/StackBar.tsx'), /export const STACK_PRODUCTS/);
    assert.doesNotMatch(src, /No tickets, no politics/);
  });
  it('control: the StackBar footer strip already used the same token', () => {
    assert.match(app('components/StackBar.tsx'), /bg-background-alt/);
  });
});

describe('3. /account is a page, and account settings are reachable from the UI', () => {
  const cfg = read('website/next.config.ts');
  const account = app('account/page.tsx');
  it('no config redirect shadows /account or /account/notifications (redirects run before routes)', () => {
    assert.doesNotMatch(cfg, /source:\s*"\/account/);
  });
  it('the index checks the session itself and links both settings pages', () => {
    assert.match(account, /sessionAccount/);
    assert.match(account, /redirect\("\/login\?next=%2Faccount"\)/);
    assert.match(account, /href: "\/account\/notifications"/);
    assert.match(account, /href: "\/account\/password"/);
  });
  it('the header avatar is a menu button (not a link to one page) that lists account settings', () => {
    const al = app('components/AccountLink.tsx');
    assert.match(al, /aria-haspopup="menu"/);
    assert.match(al, /href: "\/account", label: "Account settings"/);
    assert.match(al, /key === "Escape"/);
  });
  it('the dashboard sub-navigation lists account settings; the layout renders it once', () => {
    assert.match(app('dashboard/DashboardNav.tsx'), /href: "\/account", label: "Account settings"/);
    assert.match(app('dashboard/layout.tsx'), /<DashboardNav \/>/);
    assert.doesNotMatch(app('dashboard/page.tsx'), /<DashboardNav/);
  });
});

describe('4. /account/notifications shows notification settings, not the billing form', () => {
  const page = app('account/notifications/page.tsx');
  it('is the release-notes preference page with a pointer to billing', () => {
    assert.match(page, /Email me release notes/);
    assert.match(page, /href="\/billing"/);
    assert.doesNotMatch(page, /Enter the email you used at checkout/);
  });
  it('control: /billing is still the e-mail-link form for a subscription', () => {
    assert.match(app('billing/page.tsx'), /Enter the email you used at checkout/);
  });
});

describe('5. the empty dashboard says where host-run scans are reported', () => {
  const src = app('dashboard/page.tsx');
  it('does not claim a scan list that host scans never reach', () => {
    assert.match(src, /Scans you start from this site appear here/);
    assert.match(src, /reported on the commit and the pull request themselves/);
    assert.doesNotMatch(src, /Run your first scan to see results here/);
  });
  it('control: the list is still the verified-email query (no body email)', () => {
    const route = app('api/dashboard/route.ts');
    assert.match(route, /WHERE LOWER\(customer_email\) = \$\{email\}/);
  });
});

describe('6. /dashboard/intelligence is on the dashboard shell', () => {
  const page = app('dashboard/intelligence/page.tsx');
  it('same width and heading as /dashboard, no BRAIN tag', () => {
    assert.match(page, /max-w-4xl mx-auto/);
    assert.doesNotMatch(page, /Brain/);
    assert.doesNotMatch(page, /max-w-5xl/);
    // The dashboard column is the panel kit's (components/panel/panel.css): 1040px less the 72px gutters, the same 896px as max-w-4xl.
    assert.match(app('dashboard/page.tsx'), /<PanelShell inLayout>/);
    assert.match(app('components/panel/panel.css'), /\.cp-wrap \{ max-width: 1040px;/);
  });
  it('the placeholder names Merjax too; the lookup hashes any host URL', () => {
    assert.match(page, /placeholder="https:\/\/merjax\.com\/owner\/repo"/);
    const { hashRepoUrl } = require('../website/app/lib/scan-fingerprint-store.js');
    assert.notEqual(hashRepoUrl('https://merjax.com/o/r'), hashRepoUrl('https://github.com/o/r'));
    assert.equal(hashRepoUrl('https://merjax.com/o/r.git'), hashRepoUrl('merjax.com/o/r/'));
  });
  it('says plainly that the endpoint is operator-only, and lists the tab only for operators', () => {
    assert.match(page, /limited to GateTest operators/);
    assert.match(app('dashboard/DashboardNav.tsx'), /operatorOnly: true/);
    assert.match(app('api/dashboard/intelligence/route.ts'), /requireAdminRouteAsync/);
  });
});

describe('7. /checkout with sales paused is a page', () => {
  const src = app('checkout/page.tsx');
  const closed = src.slice(src.indexOf('function CheckoutClosed'), src.indexOf('function CheckoutOpen'));
  it('has a heading, the gate\'s own sentence, the free scan and real exits, and no price', () => {
    assert.match(closed, /<h2/);
    assert.match(closed, /<SalesClosedNote/);
    assert.match(closed, /href="\/playground"/);
    assert.match(closed, /What still works/);
    for (const href of ['/scan/preview', '/github/setup', '/developers', '/pricing', '/support']) {
      assert.ok(closed.includes(`href="${href}"`), href);
      assert.ok(fs.existsSync(path.join(root, 'website/app', href, 'page.tsx')), `${href} is a real page`);
    }
    assert.doesNotMatch(closed, /formatPrice|priceInCents|\$\d/);
  });
});

describe('mailer links: every URL our mailers build is a real page, not shadowed by a redirect', () => {
  const files = ['release-notifier.js', 'weekly-digest.js', 'digest-mailer.js', 'no-slop-gate-mailer.js'];
  const paths = new Set();
  for (const f of files) {
    const src = app(`lib/${f}`);
    for (const m of src.matchAll(/\$\{(?:SITE_URL|BASE_URL)\}(\/[a-z][a-z0-9/-]*)/g)) paths.add(m[1]);
  }
  const cfg = read('website/next.config.ts');
  it('control: the probe sees the unsubscribe and billing links', () => {
    assert.ok(paths.has('/account/notifications'));
    assert.ok(paths.has('/billing'));
  });
  for (const p of paths) {
    it(`${p} has a page route and no config redirect`, () => {
      const dir = path.join(root, 'website/app', p);
      const hasPage = ['page.tsx', 'page.ts', 'page.js', 'page.jsx'].some((f) => fs.existsSync(path.join(dir, f)));
      assert.ok(hasPage, `${p} has no page`);
      assert.ok(!cfg.includes(`source: "${p}"`), `${p} is redirected before its page`);
    });
  }
});

describe('dashboard states: loading, error with retry, unverified, and empty are distinct', () => {
  const src = app('dashboard/page.tsx');
  it('empty is gated on a real load; error and unverified have their own cards', () => {
    assert.match(src, /scansState === "ready" && scans\.length === 0/);
    assert.match(src, /Could not load your scans/);
    assert.match(src, /Verify your e-mail to see your scans/);
    assert.match(src, /setScansState\("error"\)/);
  });
  it('the sign-in check is aborted after a timeout and offers a retry', () => {
    for (const f of ['dashboard/page.tsx', 'dashboard/usage/page.tsx', 'dashboard/intelligence/page.tsx', 'account/notifications/page.tsx']) {
      const code = app(f);
      assert.match(code, /AbortController/, f);
      assert.match(code, /signal: ctl\.signal/, f);
    }
    assert.match(src, /Could not check your sign-in/);
  });
  it('the sign-in fallbacks use the one /login page, not a GitHub-only card', () => {
    for (const f of ['dashboard/page.tsx', 'dashboard/usage/page.tsx', 'account/notifications/page.tsx']) {
      const code = app(f);
      assert.match(code, /href="\/login\?next=/, f);
      assert.doesNotMatch(code, /Sign in with GitHub/, f);
    }
    assert.doesNotMatch(src, /manage your repos/);
  });
  it('usage names an unverified e-mail instead of a sign-in prompt', () => {
    assert.match(app('dashboard/usage/page.tsx'), /Verify your e-mail to see usage/);
  });
});

describe('dashboard labels and palette', () => {
  const src = app('dashboard/page.tsx');
  it('tiers use the customer-facing names (Forensic, not "nuclear") and Merjax URLs lose their host', () => {
    assert.match(src, /TIERS\[tier\]\?\.name/);
    assert.doesNotMatch(src, /\{scan\.tier\} scan/);
    assert.match(src, /github\|merjax\|gluecron/);
  });
  it('no light-theme palette classes on the dark pages', () => {
    for (const f of ['dashboard/page.tsx', 'dashboard/intelligence/page.tsx']) {
      assert.doesNotMatch(app(f), /\b(?:bg|text|border)-(?:green|red|amber|orange|emerald|yellow|slate)-\d{2,3}\b/, f);
    }
  });
  it('the intelligence page counts percentiles with an ordinal, and says "not available" to customers', () => {
    const page = app('dashboard/intelligence/page.tsx');
    assert.match(page, /function ordinal/);
    assert.doesNotMatch(page, /\}th percentile/);
    assert.match(page, /Not available for your account yet/);
  });
});

describe('the checkout exits never use the price-table anchor while paused', () => {
  it('cancel page goes through the gated link; the open-checkout error links /pricing', () => {
    assert.match(app('checkout/cancel/page.tsx'), /<NewScanLink/);
    assert.doesNotMatch(app('checkout/cancel/page.tsx'), /#pricing/);
    assert.doesNotMatch(app('checkout/page.tsx'), /#pricing/);
  });
});
