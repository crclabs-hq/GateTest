'use strict';
/**
 * GT-F.99: a ci-fix recorded as `ci_fix.not_checked` (GT-F.91) reaches the
 * customer's scan status with its reason in plain words; a ci-fix that ran
 * (no row) shows nothing. Control pair on both sides.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {
  loadCiFixNotice, ciFixNoticeFromRows, reasonInWords, repoSlug, ACTION,
} = require('../website/app/lib/ci-fix-notice.js');

const SHA = 'a'.repeat(40);

// A tagged-template stand-in for the database that records what it was asked.
function fakeSql(rows, seen = []) {
  const sql = async (strings, ...values) => { seen.push({ text: strings.join('?'), values }); return rows; };
  return sql;
}

describe('GT-F.99 ci-fix not_checked is visible to the customer', () => {
  it('a recorded not_checked row yields a plain-words notice (positive control)', async () => {
    const seen = [];
    const rows = [{ created_at: '2026-10-29T10:00:00Z', metadata: { headSha: SHA, reason: 'dispatch_http_429' } }];
    const n = await loadCiFixNotice(fakeSql(rows, seen), 'https://github.com/acme/widgets', Date.parse('2026-10-29T11:00:00Z'));
    assert.equal(n.status, 'not_checked');
    assert.match(n.sentence, /CI fix not checked for aaaaaaa: the fix service was rate limited/);
    assert.equal(seen[0].values[0], ACTION);
    assert.equal(seen[0].values[1], 'acme/widgets@%');
  });

  it('no row (the ci-fix ran, or never failed) shows no notice (control)', async () => {
    assert.equal(await loadCiFixNotice(fakeSql([]), 'https://github.com/acme/widgets'), null);
    assert.equal(ciFixNoticeFromRows([]), null);
  });

  it('an unreadable audit log or an unparseable repo shows no notice and never throws', async () => {
    const boom = async () => { throw new Error('relation "audit_log" does not exist'); };
    assert.equal(await loadCiFixNotice(boom, 'acme/widgets'), null);
    assert.equal(await loadCiFixNotice(fakeSql([{ metadata: {} }]), 'nonsense'), null);
  });

  it('every recorded reason has words, with a safe default', () => {
    for (const r of ['daily_budget_reached', 'budget_misconfigured', 'budget_ledger_unavailable', 'dispatch_network', 'dispatch_http_5xx', 'dispatch_http_403', 'dispatch_http_404', 'no operator GitHub token configured', 'something new']) {
      assert.match(reasonInWords(r), /^[a-z]/);
      assert.doesNotMatch(reasonInWords(r), /_|GITHUB_TOKEN/);
    }
  });

  it('LIKE wildcards in a repo name are escaped', async () => {
    const seen = [];
    await loadCiFixNotice(fakeSql([], seen), 'acme/we_ird%');
    assert.equal(seen[0].values[1], 'acme/we\\_ird\\%@%');
    assert.equal(repoSlug('https://github.com/acme/widgets.git'), 'acme/widgets');
  });

  it('customer copy names no AI vendor or model', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'website', 'app', 'lib', 'ci-fix-notice.js'), 'utf8');
    assert.doesNotMatch(src, /claude|anthropic|fable|sonnet|opus|gpt/i);
  });

  it('the status route carries ciFix and the page renders it', () => {
    const root = path.join(__dirname, '..', 'website', 'app');
    const route = fs.readFileSync(path.join(root, 'api', 'scan', 'status', 'route.ts'), 'utf8');
    const page = fs.readFileSync(path.join(root, 'scan', 'status', 'page.tsx'), 'utf8') + fs.readFileSync(path.join(root, 'scan', 'status', 'ScanStatusPanels.tsx'), 'utf8'); // the page and the panels it renders
    assert.match(route, /loadCiFixNotice\(sql, scan\.repo_url\)/);
    assert.match(route, /\bciFix,\n/);
    assert.match(page, /scanResult\?\.ciFix/);
  });
});
