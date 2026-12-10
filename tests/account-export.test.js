'use strict';
/**
 * GT-C.12 account export. Control pair: the seeded account's export holds every
 * finding it owns and none of another tenant's; every format (JSON, SARIF validated, PDF structure-checked) is real output.
 */
const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const X = require('../src/core/export-account');
const { withTenantTransaction } = require('../website/app/lib/tenant-rls');
const { validateSarif210 } = require('../src/core/sarif-validator');

const gather = (sql, email) => X.gatherAccountData(sql, email, withTenantTransaction);

/** Structural PDF check: header, every xref offset lands on its object, trailer, EOF. */
function assertValidPdf(buf) {
  const t = buf.toString('latin1');
  assert.ok(t.startsWith('%PDF-1.4\n') && t.trimEnd().endsWith('%%EOF'));
  const start = Number(/startxref\n(\d+)\n%%EOF/.exec(t)[1]);
  assert.ok(t.slice(start).startsWith('xref\n'));
  const rows = t.slice(start).split('\n').slice(2).filter((l) => /^\d{10} 00000 n $/.test(l));
  assert.ok(rows.length >= 5);
  rows.forEach((r, i) => assert.ok(t.slice(Number(r.slice(0, 10))).startsWith(`${i + 1} 0 obj`), `xref entry ${i + 1}`));
  return t;
}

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
    const doc = X.renderJson(await gather(sql, MINE));
    assert.deepStrictEqual(doc.scans.map((s) => s.id).sort(), ['s1', 's2']);
    assert.strictEqual(doc.counts.findings, 4); // 2 scans x (1 failed check + 1 detail line)
    assert.ok(doc.findings.some((f) => f.file === 'a.js') && doc.findings.some((f) => f.file === 'b.js'));
    const blob = JSON.stringify(doc);
    assert.ok(!blob.includes('SECRET-OTHER') && !blob.includes('x9') && !blob.includes('sub_theirs') && !blob.includes('theirs@'));
    assert.deepStrictEqual(doc.subscriptions.map((s) => s.stripe_subscription_id), ['sub_mine1']);
  });

  it('control: the other tenant gets only theirs', async () => {
    const doc = X.renderJson(await gather(fakeDb(tables()), THEIRS));
    assert.deepStrictEqual(doc.scans.map((s) => s.id), ['x9']);
    assert.ok(!JSON.stringify(doc).includes('a.js'));
  });

  it('every query is parameterised with the verified e-mail and scoped by tenant', async () => {
    const sql = fakeDb(tables());
    await gather(sql, `  ${MINE.toUpperCase()} `);
    const data = sql.queries.filter((q) => /FROM/.test(q.text));
    assert.ok(data.length >= 4);
    for (const q of data) { assert.match(q.text, /LOWER\((customer_)?email\) = \?/); assert.strictEqual(q.values[0], MINE); }
    await assert.rejects(() => gather(sql, ''), /e-mail is required/);
  });

  it('SARIF 2.1.0 carries every finding with its location', async () => {
    const sarif = X.renderSarif(await gather(fakeDb(tables()), MINE));
    assert.strictEqual(sarif.version, '2.1.0');
    const results = sarif.runs[0].results;
    assert.strictEqual(results.length, 4);
    const r = results.find((x) => x.locations[0].physicalLocation.artifactLocation.uri === 'a.js');
    assert.strictEqual(r.level, 'error');
    assert.strictEqual(r.locations[0].physicalLocation.region.startLine, 7);
    assert.ok(!JSON.stringify(sarif).includes('SECRET-OTHER'));
    const v = validateSarif210(sarif);
    assert.deepStrictEqual(v.errors, []);
    assert.ok(v.ok);
  });

  it('control: SARIF stays schema-valid with hostile paths, and the validator really rejects bad input', async () => {
    assert.strictEqual(X.safeUri('/abs/../x\\y.js', ''), 'abs/x/y.js');
    assert.strictEqual(X.safeUri('', 'https://github.com/o/r'), 'github.com/o/r');
    assert.strictEqual(X.safeUri('', ''), 'repository');
    const t = tables();
    t.scans.push({ ...scan('s3', MINE, '/etc/../passwd'), repo_url: 'https://github.com/o/s3' });
    const v = validateSarif210(X.renderSarif(await gather(fakeDb(t), MINE)));
    assert.deepStrictEqual(v.errors, []);
    assert.strictEqual(validateSarif210({ version: '2.1.0', runs: [] }).ok, false, 'positive control: the validator can fail');
  });

  it('an account with nothing exports an empty, honest document', async () => {
    const doc = X.renderJson(await gather(fakeDb(tables()), 'nobody@example.com'));
    assert.deepStrictEqual(doc.counts, { scans: 0, findings: 0, subscriptions: 0 });
  });

  it('PDF is a structurally valid document holding the account findings and none of another tenant', async () => {
    const pdf = X.renderPdf(await gather(fakeDb(tables()), MINE), new Date('2026-12-10T00:00:00Z'));
    const t = assertValidPdf(pdf);
    assert.ok(t.includes('key in a.js') && t.includes('key in b.js') && t.includes('sub_') === false);
    assert.ok(!t.includes('SECRET-OTHER'));
  });

  it('control: PDF text is escaped and a huge account paginates, never malformed', async () => {
    const t = tables();
    t.scans = Array.from({ length: 600 }, (_, i) => scan(`s${i}`, MINE, `f(${i})\\.js`));
    const text = assertValidPdf(X.renderPdf(await gather(fakeDb(t), MINE)));
    assert.ok(Number(/\/Count (\d+)/.exec(text)[1]) > 1);
    assert.ok(text.includes('f\\(1\\)\\\\.js'));
    assert.ok(text.includes('more findings not listed here'));
    assertValidPdf(require('../src/core/export-pdf').renderTextPdf([]));
  });

  it('tolerates a malformed stored result (control for the finding reader)', () => {
    assert.deepStrictEqual(X.findingsOfScan({ id: 'z', results: '{not json' }), []);
    assert.deepStrictEqual(X.findingsOfScan({ id: 'z', results: null }), []);
  });

  it('planExport: 401 signed out, 403 unverified, 400 bad format, 200 for json, sarif and pdf', async () => {
    const sql = fakeDb(tables());
    const ok = { state: 'verified', email: MINE };
    assert.strictEqual((await X.planExport({ state: 'signed_out' }, 'json', sql)).status, 401);
    assert.strictEqual((await X.planExport({ state: 'unverified', login: 'x' }, 'json', sql)).status, 403);
    assert.strictEqual((await X.planExport(ok, 'xml', sql)).status, 400);
    assert.strictEqual(sql.queries.length, 0, 'refused requests never touch the database');
    const pdf = await X.planExport(ok, 'pdf', sql, { withTenantTransaction });
    assert.strictEqual(pdf.status, 200);
    assert.strictEqual(pdf.contentType, 'application/pdf');
    assert.match(pdf.filename, /\.pdf$/);
    assertValidPdf(pdf.body);
    const json = await X.planExport(ok, 'json', sql, { withTenantTransaction });
    assert.strictEqual(json.status, 200);
    assert.match(json.filename, /^gatetest-export-\d{4}-\d{2}-\d{2}\.json$/);
    assert.deepStrictEqual(json.body.scans.map((s) => s.id).sort(), ['s1', 's2']);
    const sarif = await X.planExport(ok, 'SARIF', sql, { withTenantTransaction });
    assert.match(sarif.contentType, /sarif/);
    assert.strictEqual(sarif.body.version, '2.1.0');
  });

  it('route and UI: identity is the session, all three formats offered, no secrets selected', () => {
    const src = fs.readFileSync(path.join(__dirname, '../website/app/api/account/export/route.ts'), 'utf8');
    assert.match(src, /sessionAccount\(\)/);
    assert.match(src, /planExport/);
    assert.ok(!/searchParams\.get\(["']email/.test(src));
    const ui = fs.readFileSync(path.join(__dirname, '../website/app/account/data/AccountDataActions.tsx'), 'utf8');
    assert.match(ui, /download\("pdf"\)/, 'the UI offers all three formats');
    assert.ok(!/PDF export is not yet available/.test(ui));
    const lib = fs.readFileSync(path.join(__dirname, '../src/core/export-account.js'), 'utf8');
    assert.ok(!/api_key|slack_webhook/.test(lib.replace(/\/\*[\s\S]*?\*\//g, '')));
  });
});
