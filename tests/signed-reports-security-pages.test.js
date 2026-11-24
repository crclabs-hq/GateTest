/**
 * The Signed reports page and the Security page tell the truth and take their
 * values from one place.
 *
 * - The security contact is SUPPORT_EMAIL, imported (never typed); security.txt
 *   (RFC 9116) agrees with it and points its Policy at /security.
 * - No sentence claims a SOC 2 mapping or penetration testing (Craig
 *   2026-10-01: neither exists in any tier). They may be named only to say
 *   they are NOT there.
 * - Each page has a canonical, a BreadcrumbList and no infrastructure vendor.
 * - Control pair: the negation check is shown to fire on a positive claim.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'website', 'app');
const { SUPPORT_EMAIL, siteUrl } = require(path.join(APP, 'lib', 'site-url.js'));

const read = (...p) => fs.readFileSync(path.join(APP, ...p), 'utf8');

const SOURCES = {
  signedPage: read('product', 'signed-reports', 'page.tsx'),
  signedData: read('product', 'signed-reports', 'signed-reports-data.ts'),
  securityPage: read('security', 'page.tsx'),
  policy: read('security', 'disclosure-policy.ts'),
};

const CLAIM = /\bSOC\s?2\b|\bpen(?:etration)?[- ]?test(?:ing|s)?\b/i;
const NEGATION = /\b(no|not|never|neither|nor|without)\b/i;

/** Sentences naming SOC 2 or pen testing that do not also say "no/not". */
function unnegatedClaims(text) {
  return text
    .split(/(?<=[.!?])\s+|\n/)
    .filter((s) => CLAIM.test(s) && !NEGATION.test(s) && !/^\s*(\/\/|\*|\/\*)/.test(s));
}

describe('signed reports and security pages', () => {
  it('the security contact is imported from site-url, never typed', () => {
    assert.match(SOURCES.policy, /import \{[^}]*SUPPORT_EMAIL[^}]*\} from "@\/app\/lib\/site-url"/);
    for (const [name, src] of Object.entries(SOURCES)) {
      assert.ok(!/[A-Za-z0-9._-]+@[A-Za-z0-9-]+\.[a-z]{2,}/.test(src), `${name} types an e-mail address`);
      assert.ok(!/gatetest\.(io|ai)/.test(src), `${name} types the domain`);
    }
    assert.match(SOURCES.securityPage, /SECURITY_CONTACT/);
  });

  it('security.txt agrees with the imported values and points at /security', () => {
    const txt = fs.readFileSync(path.join(ROOT, 'website', 'public', '.well-known', 'security.txt'), 'utf8');
    for (const field of ['Contact', 'Expires', 'Preferred-Languages', 'Canonical', 'Policy']) {
      assert.match(txt, new RegExp(`^${field}:`, 'm'), `security.txt lacks ${field} (RFC 9116)`);
    }
    assert.ok(txt.includes(`Contact: mailto:${SUPPORT_EMAIL}`));
    assert.ok(txt.includes(`Canonical: ${siteUrl('/.well-known/security.txt')}`));
    assert.ok(txt.includes(`Policy: ${siteUrl('/security')}`));
  });

  it('no sentence claims a SOC 2 mapping or penetration testing', () => {
    for (const [name, src] of Object.entries(SOURCES)) {
      assert.deepStrictEqual(unnegatedClaims(src), [], `${name} claims SOC 2 or pen testing`);
    }
    // The page does say, plainly, that neither exists.
    assert.match(SOURCES.signedData, /no SOC 2 mapping and no penetration testing/i);
  });

  it('control: the claim detector fires on a positive claim and stays quiet on the negation', () => {
    assert.strictEqual(unnegatedClaims('The pack maps findings to SOC 2 controls.').length, 1);
    assert.strictEqual(unnegatedClaims('Every plan includes penetration testing.').length, 1);
    assert.strictEqual(unnegatedClaims('There is no SOC 2 mapping and no penetration testing.').length, 0);
  });

  it('each page sets a canonical, a BreadcrumbList and no bounty promise', () => {
    assert.match(SOURCES.signedPage, /path: "\/product\/signed-reports"/);
    assert.match(SOURCES.securityPage, /path: "\/security"/);
    for (const page of [SOURCES.signedPage, SOURCES.securityPage]) {
      assert.match(page, /breadcrumbSchema\(/);
      assert.match(page, /contentMetadata\(/);
    }
    for (const [name, src] of Object.entries(SOURCES)) {
      assert.ok(!/\bbounty\b|\breward\b/i.test(src), `${name} mentions a bounty (Boss Rule 9)`);
    }
  });

  it('/trust reads the same disclosure policy instead of keeping a second copy', () => {
    const trust = read('trust', 'trust-content-2.ts');
    assert.match(trust, /from "\.\.\/security\/disclosure-policy"/);
    assert.ok(!trust.includes('We will not pursue legal action'), 'trust still carries its own safe-harbour text');
  });
});
