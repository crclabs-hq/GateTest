'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const {
  DEFAULT_DAYS, DEFAULT_LIMIT, MAX_RULE_COUNT, EXIT, ORG_COLUMNS, SCAN_FINDINGS_QUERIES, SCAN_FINDINGS_NULL_ORG_QUERY,
  toOpaqueOrgKey, normalizeNoiseRow, parseArgs, exportRuleNoiseSnapshot, runCli,
} = require('../scripts/ops/export-rule-noise-snapshot');
const { buildDemotions } = require('../scripts/generate-rule-demotions');
const DataIntegrityModule = require('../src/modules/data-integrity');
const { PUBLIC_FIGURE_SOURCES } = require('../website/app/lib/scan-telemetry-sanitize');

const makeTmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'gt-noise-export-unit-'));
const COLS = [{ column_name: 'id' }, { column_name: 'ts' }, { column_name: 'rules' }, { column_name: 'org_hash' }];

describe('parseArgs validation', () => {
  it('applies bounded defaults and parses valid flags', () => {
    const def = parseArgs([]);
    assert.deepEqual([def.days, def.limit, def.out, def.dryRun, def.json], [DEFAULT_DAYS, DEFAULT_LIMIT, null, true, false]);
    const custom = parseArgs(['--days', '30', '--limit=500', '--out', 'snap.json', '--apply', '--json']);
    assert.deepEqual([custom.days, custom.limit, custom.dryRun, custom.apply, custom.json], [30, 500, false, true, true]);
    assert.ok(path.isAbsolute(custom.out) && custom.out.endsWith('snap.json'));
  });

  it('rejects bad --days, bad --limit, bad --out paths, and conflicting flags', () => {
    for (const bad of [
      ['--days', '0'], ['--days', '366'], ['--days=-5'], ['--days=abc'], ['--days=1.5'], ['--days'],
      ['--limit', '0'], ['--limit=50001'], ['--limit=nope'], ['--limit'],
      ['--out', ''], ['--out', 'dir/'], ['--out', 'bad\0file.json'], ['--out'],
      ['--apply'], ['--apply', '--dry-run', '--out', 'a.json'], ['--unknown-flag'],
    ]) assert.throws(() => parseArgs(bad), `must reject ${JSON.stringify(bad)}`);
  });
});

describe('normalizeNoiseRow & opaque org attribution', () => {
  it('preserves opaque org keys, hashes raw org strings with org_ prefix, and drops unattributed rows', () => {
    const [opaqueOrg, opaqueEmail] = [`org_${'a'.repeat(32)}`, `em:${'b'.repeat(64)}`];
    assert.equal(toOpaqueOrgKey(opaqueOrg), opaqueOrg);
    assert.equal(toOpaqueOrgKey(opaqueEmail), opaqueEmail);
    const hashed = toOpaqueOrgKey('alice@acme.example');
    assert.match(hashed, /^org_[0-9a-f]{64}$/);
    const variants = ['alice@acme.example', ' Alice@acme.example ', 'ALICE@acme.example', 'alice@Acme.example', 'alice@ACME.EXAMPLE'];
    assert.equal(new Set(variants.map(toOpaqueOrgKey)).size, 1, 'casing/whitespace variants must collapse to 1 org key');
    assert.ok(!hashed.includes('alice') && !hashed.includes('acme'));
    for (const rawOrg of [null, undefined, '', '   ']) {
      assert.deepEqual(normalizeNoiseRow({ ts: '2026-12-01T00:00:00Z', org: rawOrg, rules: [{ id: 'seo:title-empty', fired: 1, silenced: 1 }] }), { ok: false, reason: 'unattributed' });
    }
  });

  it('filters malformed rule entries, strips unknown rule ids, and sorts rules canonically', () => {
    const res = normalizeNoiseRow({
      id: 42, ts: '2026-12-01T01:02:03Z', org_hash: 'raw-tenant@corp.example',
      rules: [
        null, 'bad', { id: '', fired: 1, silenced: 0 }, { id: 'seo:title-empty', fired: -1, silenced: 2 },
        { id: 'seo:title-empty', fired: 1.7, silenced: 0.3 }, { id: 'seo:title-empty', fired: 1e308, silenced: 0 },
        { id: 'seo:robots-txt', fired: MAX_RULE_COUNT + 1, silenced: 0 },
        { id: 'seo:robots-txt', fired: 900_000_000, silenced: 0 }, { id: 'seo:robots-txt', fired: 900_000_000, silenced: 0 },
        { id: 'not-a-real-rule:custom', fired: 5, silenced: 5 }, { id: 'seo:title-empty', fired: 0, silenced: 0 },
        { id: 'seo:title-empty', fired: 4, silenced: 2 }, { id: 'seo:h1-missing', fired: 3, silenced: 1 },
      ],
    });
    assert.equal(res.ok, true);
    assert.match(res.row.org, /^org_[0-9a-f]{64}$/);
    assert.deepEqual(res.row.rules, [{ id: 'seo:h1-missing', fired: 3, silenced: 1 }, { id: 'seo:title-empty', fired: 4, silenced: 2 }]);
    assert.equal(normalizeNoiseRow({ ts: 'not-a-date', org: `org_${'c'.repeat(32)}`, rules: [{ id: 'seo:title-empty', fired: 1, silenced: 0 }] }).reason, 'invalid_timestamp');
    assert.equal(normalizeNoiseRow({ ts: '2026-12-01T00:00:00Z', org: `org_${'c'.repeat(32)}`, rules: 'not-json' }).reason, 'empty_rules');
  });
});

describe('fail-closed three-state honesty, empty export, and deterministic sorting', () => {
  it('missing DATABASE_URL returns not_checked (exit 3) and never touches --out', async () => {
    const dir = makeTmpDir();
    const out = path.join(dir, 'snapshot.json');
    try {
      const cli = await runCli(['--out', out, '--apply', '--json'], {});
      assert.deepEqual([cli.exitCode, cli.report.status, fs.existsSync(out)], [EXIT.NOT_CHECKED, 'not_checked', false]);
      assert.match(cli.report.reason, /DATABASE_URL/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('DB error redacts credentials, exits 3, and leaves pre-existing --out untouched', async () => {
    const dir = makeTmpDir();
    const out = path.join(dir, 'existing.json');
    fs.writeFileSync(out, '["sentinel"]\n', 'utf8');
    const badSql = { query: async () => { throw new Error('connect ECONNREFUSED postgresql://ops:topsecretpass@db.internal:5432/gt'); } };
    try {
      const cli = await runCli(['--out', out, '--apply'], { DATABASE_URL: 'postgresql://ops:topsecretpass@db.internal:5432/gt' }, { sql: badSql });
      assert.deepEqual([cli.exitCode, cli.report.status], [EXIT.NOT_CHECKED, 'not_checked']);
      assert.ok(!cli.report.reason.includes('topsecretpass') && !cli.stderr.includes('topsecretpass'));
      assert.equal(fs.readFileSync(out, 'utf8'), '["sentinel"]\n');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('missing scan_findings table returns not_checked (exit 3) without writing --out', async () => {
    const dir = makeTmpDir();
    const out = path.join(dir, 'missing-table.json');
    try {
      const res = await exportRuleNoiseSnapshot({ out, dryRun: false }, { sql: { query: async () => [] } });
      assert.deepEqual([res.status, res.exitCode, fs.existsSync(out)], ['not_checked', EXIT.NOT_CHECKED, false]);
      assert.match(res.reason, /scan_findings/);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('zero attributed rows writes valid [] with status empty and feeds generate-rule-demotions as not-enough-data', async () => {
    const dir = makeTmpDir();
    const out = path.join(dir, 'empty.json');
    const sql = { query: async (t) => (t.includes('information_schema') ? COLS : [{ id: 1, ts: '2026-12-01T00:00:00Z', org: null, rules: [{ id: 'seo:title-empty', fired: 10, silenced: 5 }] }]) };
    try {
      const cli = await runCli(['--out', out, '--apply'], {}, { sql });
      assert.deepEqual([cli.exitCode, cli.report.status, cli.report.unattributedRows], [EXIT.OK, 'empty', 1]);
      assert.match(cli.stderr, /status=empty/);
      const written = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepEqual(written, []);
      assert.equal(buildDemotions(written).status, 'not-enough-data');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('exports rows deterministically sorted by (ts, id) with atomic write and no leftover temp files', async () => {
    const dir = makeTmpDir();
    const out = path.join(dir, 'sorted.json');
    const sql = {
      query: async (t) => (t.includes('information_schema') ? COLS : [
        { id: 10, ts: '2026-12-02T00:00:00Z', org: `org_${'2'.repeat(32)}`, rules: [{ id: 'seo:title-empty', fired: 5, silenced: 2 }] },
        { id: 2, ts: '2026-12-01T00:00:00Z', org: `org_${'1'.repeat(32)}`, rules: [{ id: 'seo:title-empty', fired: 3, silenced: 1 }, { id: 'seo:h1-missing', fired: 1, silenced: 1 }] },
        { id: 1, ts: '2026-12-01T00:00:00Z', org: `org_${'0'.repeat(32)}`, rules: [{ id: 'seo:robots-txt', fired: 2, silenced: 0 }] },
      ]),
    };
    try {
      const res = await exportRuleNoiseSnapshot({ out, dryRun: false }, { sql });
      assert.deepEqual([res.status, res.exportedRows, res.wroteFile], ['ok', 3, true]);
      assert.deepEqual(fs.readdirSync(dir), ['sorted.json']);
      const written = JSON.parse(fs.readFileSync(out, 'utf8'));
      assert.deepEqual(written.map((r) => r.org), [`org_${'0'.repeat(32)}`, `org_${'1'.repeat(32)}`, `org_${'2'.repeat(32)}`]);
      assert.deepEqual(written[1].rules.map((r) => r.id), ['seo:h1-missing', 'seo:title-empty']);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('static SQL query map and dataIntegrity SQLi control pair', () => {
  const EXPECTED_TAIL = "AS org, rules FROM scan_findings WHERE CASE WHEN jsonb_typeof(rules) = 'array' THEN jsonb_array_length(rules) > 0 ELSE false END AND ts > NOW() - ($1::int * INTERVAL '1 day') AND source = ANY($2::text[]) ORDER BY ts DESC, id DESC LIMIT $3::int";

  it('emits exact static parameterized SQL for every ORG_COLUMNS entry and fail-closed NULL fallback', async () => {
    assert.equal(Object.isFrozen(SCAN_FINDINGS_QUERIES), true);
    assert.deepEqual(Object.keys(SCAN_FINDINGS_QUERIES), [...ORG_COLUMNS]);
    assert.equal(SCAN_FINDINGS_NULL_ORG_QUERY, `SELECT id, ts, NULL::text ${EXPECTED_TAIL}`);

    const cases = [
      ...ORG_COLUMNS.map((col) => ({ col, expectedExpr: col, cols: [{ column_name: 'id' }, { column_name: 'ts' }, { column_name: 'rules' }, { column_name: col }] })),
      { col: null, expectedExpr: 'NULL::text', cols: [{ column_name: 'id' }, { column_name: 'ts' }, { column_name: 'rules' }] },
      { col: null, expectedExpr: 'NULL::text', cols: [{ column_name: 'id' }, { column_name: 'ts' }, { column_name: 'rules' }, { column_name: 'toString' }] },
    ];
    for (const tc of cases) {
      const captured = [];
      const sql = {
        query: async (text, params) => {
          if (text.includes('information_schema')) return tc.cols;
          captured.push({ text, params });
          return [];
        },
      };
      const res = await exportRuleNoiseSnapshot({ days: 14, limit: 250, dryRun: true }, { sql });
      assert.equal(res.status, 'empty');
      assert.equal(res.orgColumn, tc.col);
      assert.equal(captured.length, 1);
      assert.equal(captured[0].text, `SELECT id, ts, ${tc.expectedExpr} ${EXPECTED_TAIL}`);
      assert.deepEqual(captured[0].params, [14, [...PUBLIC_FIGURE_SOURCES], 250]);
    }
  });

  it('control pair: real export-rule-noise-snapshot.js has 0 data:sql-injection findings; dynamic interpolation fires', async () => {
    const scanSingle = async (relDest, source) => {
      const dir = makeTmpDir();
      try {
        const dest = path.join(dir, relDest);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, source, 'utf8');
        fs.writeFileSync(path.join(dir, 'package.json'), '{"name":"sqli-ctrl","version":"1.0.0"}\n', 'utf8');
        const checks = [];
        await new DataIntegrityModule().run({ addCheck: (name, passed, details = {}) => checks.push({ name, passed, ...details }) }, { projectRoot: dir });
        return checks.filter((c) => !c.passed);
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    };

    const realSource = fs.readFileSync(path.resolve(__dirname, '../scripts/ops/export-rule-noise-snapshot.js'), 'utf8');
    const cleanFails = await scanSingle('scripts/ops/export-rule-noise-snapshot.js', realSource);
    const cleanSqli = cleanFails.filter((c) => c.name.startsWith('data:sql-injection'));
    const cleanBlocking = cleanFails.filter((c) => c.severity === 'error');
    assert.deepEqual(cleanSqli, [], `expected 0 data:sql-injection findings, got: ${JSON.stringify(cleanSqli)}`);
    assert.deepEqual(cleanBlocking, [], `expected 0 blocking/error findings, got: ${JSON.stringify(cleanBlocking)}`);

    const unsafeSource = "async function bad(sql, userCol) {\n  return sql.query(`SELECT id, ts, ${userCol} AS org, rules FROM scan_findings`, []);\n}\nmodule.exports = { bad };\n";
    const unsafeFails = await scanSingle('scripts/ops/unsafe-query.js', unsafeSource);
    const unsafeSqli = unsafeFails.filter((c) => c.name.startsWith('data:sql-injection'));
    assert.equal(unsafeSqli.length, 1, `expected negative control to fire data:sql-injection, got: ${JSON.stringify(unsafeFails)}`);
    assert.equal(unsafeSqli[0].severity, 'error');
    assert.equal(unsafeSqli[0].line, 2);
  });
});
