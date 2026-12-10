'use strict';
/**
 * GT-C.12 account export. Control pair: the seeded account's export holds every
 * finding it owns and none of another tenant's; PDF is NOT CHECKED, never a fake.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const X = require('../website/app/lib/account-export');
const { validateSarif } = (() => { try { return require('../src/core/sarif-validator'); } catch { return {}; } })();

const MINE = 'mine@example.com';
const THEIRS = 'theirs@example.com';

/** In-memory tenant-aware fake: a query returns only rows whose e-mail equals the bound parameter. */
function fakeDb(tables) {
  const run = (strings, values) => {
    const q = strings.join('?').replace(/\s+/g, ' ');
    if (/set_config/.test(q)) return [];
    const t = /FROM (\w+)/.exec(q)[1];
    const email = values[0];
    return (tables[t] || []).filter((r) => String(r.customer_email || r.email).toLowerCase() === email);
  };
  const sql = () => { throw new Error('use transaction'); };
  sql.queries = [];
  sql.transaction = async (fn) => {
    const tx = (strings, ...values) => { sql.queries.push({ text: strings.join('?'), values }); return run(strings, values); };
    return fn(tx);
  };
  return sql;
}

const scan = (id, email, file) => ({
  id, customer_email: email, repo_url: `github.com/o/${id}`, tier: 'full', status: 'complete', score: 90,
  results: { modules: [
    { name: 'secrets', checks: [{ name: 'hardcoded-key', passed: false, severity: 'error', details: { message: `key in ${file}`, file, line: 7 } }, { name: 'ok', passed: true }] },
    { name: 'lint', details: ['unused var'], status: 'warn' },
  ] },
});
const tables = () => ({
  scans: [scan('s1', MINE, 'a.js'), scan('s2', MINE, 'b.js'), scan('x9', THEIRS, 'SECRET-OTHER.js')],
  customers: [{ email: MINE, github_login: 'me' }, { email: THEIRS, github_login: 'them' }],
  continuous_subscriptions: [{ customer_email: MINE, stripe_subscription_id: 'sub_mine1', status: 'active' }, { customer_email: THEIRS, stripe_subscription_id: 'sub_theirs', status: 'active' }],
  mcp_subscriptions: [],
});

describe('account export', () => {
  it('JSON holds every finding the account owns and none of another tenant', async () => {
    const sql = fakeDb(tables());
    const doc = X.renderJson(await X.gatherAccountData(sql, MINE));
    assert.deepStrictEqual(doc.scans.map((s) => s.id).sort(), ['s1', 's2']);
    assert.strictEqual(doc.counts.findings, 4); // 2 scans x (1 failed check + 1 detail line)
    assert.ok(doc.findings.some((f) => f.file === 'a.js') && doc.findings.some((f) => f.file === 'b.js'));
    const blob = JSON.stringify(doc);
    assert.ok(!blob.includes('SECRET-OTHER') && !blob.includes('x9') && !blob.includes('sub_theirs') && !blob.includes('theirs@'));
    assert.deepStrictEqual(doc.subscriptions.map((s) => s.stripe_subscription_id), ['sub_mine1']);
  });

  it('control: the other tenant gets only theirs', async () => {
    const doc = X.renderJson(await X.gatherAccountData(fakeDb(tables()), THEIRS));
    assert.deepStrictEqual(doc.scans.map((s) => s.id), ['x9']);
    assert.ok(!JSON.stringify(doc).includes('a.js'));
  });

  it('every query is parameterised with the verified e-mail and scoped by tenant', async () => {
    const sql = fakeDb(tables());
    await X.gatherAccountData(sql, `  ${MINE.toUpperCase()} `);
    const data = sql.queries.filter((q) => /FROM/.test(q.text));
    assert.ok(data.length >= 4);
    for (const q of data) { assert.match(q.text, /LOWER\((customer_)?email\) = \?/); assert.strictEqual(q.values[0], MINE); }
    await assert.rejects(() => X.gatherAccountData(sql, ''), /e-mail is required/);
  });

  it('SARIF 2.1.0 carries every finding with its location', async () => {
    const sarif = X.renderSarif(await X.gatherAccountData(fakeDb(tables()), MINE));
    assert.strictEqual(sarif.version, '2.1.0');
    const results = sarif.runs[0].results;
    assert.strictEqual(results.length, 4);
    const r = results.find((x) => x.locations[0].physicalLocation.artifactLocation.uri === 'a.js');
    assert.strictEqual(r.level, 'error');
    assert.strictEqual(r.locations[0].physicalLocation.region.startLine, 7);
    assert.ok(!JSON.stringify(sarif).includes('SECRET-OTHER'));
    if (validateSarif) assert.ok(validateSarif(sarif));
  });

  it('an account with nothing exports an empty, honest document', async () => {
    const doc = X.renderJson(await X.gatherAccountData(fakeDb(tables()), 'nobody@example.com'));
    assert.deepStrictEqual(doc.counts, { scans: 0, findings: 0, subscriptions: 0 });
  });

  it('PDF is NOT CHECKED with a reason, never a fake file', () => {
    const p = X.renderPdf();
    assert.strictEqual(p.state, 'not_checked');
    assert.ok(p.reason.length > 20);
  });

  it('tolerates a malformed stored result (control for the finding reader)', () => {
    assert.deepStrictEqual(X.findingsOfScan({ id: 'z', results: '{not json' }), []);
    assert.deepStrictEqual(X.findingsOfScan({ id: 'z', results: null }), []);
  });

  it('planExport: 401 signed out, 403 unverified, 400 bad format, 501 pdf, 200 verified', async () => {
    const sql = fakeDb(tables());
    const ok = { state: 'verified', email: MINE };
    assert.strictEqual((await X.planExport({ state: 'signed_out' }, 'json', sql)).status, 401);
    assert.strictEqual((await X.planExport({ state: 'unverified', login: 'x' }, 'json', sql)).status, 403);
    assert.strictEqual((await X.planExport(ok, 'xml', sql)).status, 400);
    const pdf = await X.planExport(ok, 'pdf', sql);
    assert.strictEqual(pdf.status, 501);
    assert.strictEqual(pdf.body.state, 'not_checked');
    assert.strictEqual(sql.queries.length, 0, 'refused and pdf requests never touch the database');
    const json = await X.planExport(ok, 'json', sql);
    assert.strictEqual(json.status, 200);
    assert.match(json.filename, /^gatetest-export-\d{4}-\d{2}-\d{2}\.json$/);
    assert.deepStrictEqual(json.body.scans.map((s) => s.id).sort(), ['s1', 's2']);
    const sarif = await X.planExport(ok, 'SARIF', sql);
    assert.match(sarif.contentType, /sarif/);
    assert.strictEqual(sarif.body.version, '2.1.0');
  });

  it('route and UI: identity is the session, no PDF button that can only fail, no secrets selected', () => {
    const src = fs.readFileSync(path.join(__dirname, '../website/app/api/account/export/route.ts'), 'utf8');
    assert.match(src, /sessionAccount\(\)/);
    assert.match(src, /planExport/);
    assert.ok(!/searchParams\.get\(["']email/.test(src));
    const ui = fs.readFileSync(path.join(__dirname, '../website/app/account/data/AccountDataActions.tsx'), 'utf8');
    assert.ok(!/<button[^>]*>[^<]*pdf/i.test(ui) && !/format=pdf|"pdf"/i.test(ui), 'no PDF control until a renderer exists');
    assert.match(ui, /PDF export is not yet available/, 'the UI says PDF is unavailable instead of hiding it');
    const lib = fs.readFileSync(path.join(__dirname, '../website/app/lib/account-export.js'), 'utf8');
    assert.ok(!/api_key|slack_webhook/.test(lib.replace(/\/\*[\s\S]*?\*\//g, '')));
  });
});
