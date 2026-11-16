'use strict';

// PHP support status is DERIVED from the current date (WP-DATA honesty fix).
// Control pairs: each EOL boundary is tested the day before and the day after.

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const WpPhpVersionEol = require('../src/modules/wp-php-version-eol');
const { phpStatus, recommendedBranch, PHP_BRANCHES } = WpPhpVersionEol;
const { TestResult: Result } = require('../src/core/runner');
const { notCheckedVerdict } = require('../src/core/not-checked');

const find = (r, prefix) => (r.checks || []).find((c) => c.name.startsWith(prefix));

async function runWith(poweredBy, now) {
  const fetchFn = async () => ({ status: 200, headers: poweredBy ? { 'x-powered-by': poweredBy } : {}, body: '' });
  const r = new Result();
  await new WpPhpVersionEol().run(r, { wpPhpVersionEol: { url: 'https://x.com', fetchFn, now } });
  return r;
}

describe('phpStatus: clock either side of each date', () => {
  it('8.1 security-only before 2025-12-31, eol after', () => {
    assert.equal(phpStatus('8.1', '2025-12-31'), 'security-only');
    assert.equal(phpStatus('8.1', '2026-01-01'), 'eol');
  });
  it('8.2 active until 2024-12-31, then security-only until 2026-12-31, then eol', () => {
    assert.equal(phpStatus('8.2', '2024-12-31'), 'active');
    assert.equal(phpStatus('8.2', '2025-01-01'), 'security-only');
    assert.equal(phpStatus('8.2', '2026-12-31'), 'security-only');
    assert.equal(phpStatus('8.2', '2027-01-01'), 'eol');
  });
  it('8.4 flips to security-only on 2027-01-01', () => {
    assert.equal(phpStatus('8.4', '2026-12-31'), 'active');
    assert.equal(phpStatus('8.4', '2027-01-01'), 'security-only');
  });
  it('a branch outside the table, or an unreadable clock, is not-checked', () => {
    assert.equal(phpStatus('8.9', '2026-11-13'), 'not-checked');
    assert.equal(phpStatus('8.2', 'not a date'), 'not-checked');
  });
  it('table has every branch from 5.6 through 8.5 with ordered dates', () => {
    for (const b of ['5.6', '7.0', '7.1', '7.2', '7.3', '7.4', '8.0', '8.1', '8.2', '8.3', '8.4', '8.5']) {
      const e = PHP_BRANCHES[b];
      assert.ok(e, b);
      assert.ok(e.released < e.activeEnd && e.activeEnd <= e.securityEnd, b);
    }
  });
});

describe('recommendedBranch is derived, not typed', () => {
  it('is the newest actively supported released branch', () => {
    assert.equal(recommendedBranch('2026-11-13'), '8.5');
    assert.equal(recommendedBranch('2025-06-01'), '8.4');
  });
  it('does not recommend a branch before it was released', () => {
    assert.equal(recommendedBranch('2025-06-01'), '8.4');
  });
});

describe('WpPhpVersionEol run, injected clock', () => {
  it('PHP 8.1 on 2026-11-13 is EOL (error), not security-only', async () => {
    const r = await runWith('PHP/8.1.27', '2026-11-13');
    const hit = find(r, 'wp-php-eol:eol:8.1');
    assert.ok(hit);
    assert.equal(hit.severity, 'error');
    assert.match(hit.message, /2025-12-31/);
    assert.match(hit.message, /PHP 8\.5/);
  });
  it('look-alike: the same 8.1 on 2025-06-01 is only a warning', async () => {
    const r = await runWith('PHP/8.1.27', '2025-06-01');
    const hit = find(r, 'wp-php-eol:security-only:8.1');
    assert.ok(hit);
    assert.equal(hit.severity, 'warning');
    assert.match(hit.message, /PHP 8\.4/);
  });
  it('PHP 8.5 is known and active on 2026-11-13', async () => {
    const r = await runWith('PHP/8.5.0', '2026-11-13');
    assert.ok(find(r, 'wp-php-eol:active:8.5'));
  });
  it('a branch newer than the table is NOT CHECKED, not a pass', async () => {
    const r = await runWith('PHP/8.9.0', '2026-11-13');
    const hit = find(r, 'wp-php-eol:not-checked:8.9.0');
    assert.ok(hit);
    assert.equal(hit.notChecked, true);
    assert.match(hit.message, /NOT CHECKED/);
    assert.equal(notCheckedVerdict(r.checks).kind, 'not_checked');
  });
  it('no detectable version is NOT CHECKED', async () => {
    const r = await runWith(null, '2026-11-13');
    assert.equal(notCheckedVerdict(r.checks).kind, 'not_checked');
  });
});
