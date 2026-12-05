'use strict';

// =============================================================================
// Scan telemetry — anonymized per-scan finding capture + opt-out + uploader.
// Craig 2026-07-11: every scan feeds the flywheel; NEVER code/paths/findings.
// =============================================================================

const { describe, it, beforeEach, afterEach } = require('node:test');
const { makeTempDir } = require('./helpers/tmp-dir');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const scanTelemetry = require('../src/core/scan-telemetry');
const uploader = require('../src/core/telemetry-uploader');
const schemaLedger = require('./helpers/schema-ledger');

// Tables are created by the migration runner (ADR-003); the stores under test only ask the ledger.
beforeEach(() => schemaLedger.at(11)); // the MCP key lookup needs migration 0011
afterEach(() => schemaLedger.reset());

// A runner-summary fixture in the real _buildSummary shape.
function makeSummary() {
  return {
    gateStatus: 'BLOCKED',
    duration: 1234,
    suite: 'full',
    checks: { errors: 3, warnings: 5 },
    results: [
      { module: 'secrets', status: 'failed', errors: 2, warnings: 0, softErrors: 0,
        // These PII-shaped fields must NOT survive into the record:
        checks: [{ message: 'hardcoded key at src/db.js:14', file: 'src/db.js', line: 14 }] },
      { module: 'accessibility', status: 'passed', errors: 0, warnings: 5, softErrors: 1, checks: [] },
      { module: 'deadCode', status: 'skipped', errors: 0, warnings: 0, softErrors: 0, checks: [] },
    ],
  };
}

function tmpFile() {
  return path.join(os.tmpdir(), `gt-scan-tel-${Date.now()}-${Math.random().toString(36).slice(2)}.jsonl`);
}

let savedEnv;
beforeEach(() => { savedEnv = process.env.GATETEST_NO_TELEMETRY; delete process.env.GATETEST_NO_TELEMETRY; });
afterEach(() => { if (savedEnv === undefined) delete process.env.GATETEST_NO_TELEMETRY; else process.env.GATETEST_NO_TELEMETRY = savedEnv; });

describe('scan-telemetry — _buildRecord shape + anonymization', () => {
  it('captures module names + counts and NOTHING else', () => {
    const rec = scanTelemetry._buildRecord(makeSummary(), { source: 'cli', suite: 'full' });
    assert.equal(rec.source, 'cli');
    assert.equal(rec.suite, 'full');
    assert.equal(rec.gateStatus, 'BLOCKED');
    assert.equal(rec.durationMs, 1234);
    assert.equal(rec.totalErrors, 3);
    assert.equal(rec.totalWarnings, 5);
    assert.equal(rec.modules.length, 3);
    const secrets = rec.modules.find((m) => m.name === 'secrets');
    // `suppressed` added 2026-07-27 for the noise model (KI #76). Same
    // privacy class as errors/warnings/soft: an integer count, never a path,
    // message, or fragment of code. This deepEqual is the gate on that — any
    // future field must be justified here before it can ship.
    assert.deepEqual(secrets, { name: 'secrets', errors: 2, warnings: 0, soft: 0, suppressed: 0, status: 'failed' });
  });

  it('never emits a file path, code, or finding message anywhere in the record', () => {
    const rec = scanTelemetry._buildRecord(makeSummary(), { source: 'cli' });
    const serialized = JSON.stringify(rec);
    assert.ok(!serialized.includes('src/db.js'), 'file path leaked');
    assert.ok(!serialized.includes('hardcoded key'), 'finding message leaked');
    assert.ok(!/\bfile\b|\bline\b|\bmessage\b|\bchecks\b/.test(serialized), `PII-shaped key leaked: ${serialized}`);
  });

  it('gateStatus normalizes to PASSED / BLOCKED / REPORT_ONLY only', () => {
    const passed = scanTelemetry._buildRecord({ gateStatus: 'PASSED', results: [] }, {});
    assert.equal(passed.gateStatus, 'PASSED');
    const reportOnly = scanTelemetry._buildRecord({ gateStatus: 'REPORT_ONLY', results: [] }, {});
    assert.equal(reportOnly.gateStatus, 'REPORT_ONLY');
    const weird = scanTelemetry._buildRecord({ gateStatus: 'WHATEVER', results: [] }, {});
    assert.equal(weird.gateStatus, 'BLOCKED');
  });
});

describe('scan-telemetry — recordScanFindings write + opt-out', () => {
  it('appends exactly one JSONL line per scan', () => {
    const fp = tmpFile();
    try {
      const r1 = scanTelemetry.recordScanFindings(makeSummary(), { source: 'cli', filePath: fp });
      const r2 = scanTelemetry.recordScanFindings(makeSummary(), { source: 'mcp', filePath: fp });
      assert.equal(r1.recorded, true);
      assert.equal(r2.recorded, true);
      const lines = fs.readFileSync(fp, 'utf-8').split('\n').filter(Boolean);
      assert.equal(lines.length, 2);
      assert.equal(JSON.parse(lines[0]).source, 'cli');
      assert.equal(JSON.parse(lines[1]).source, 'mcp');
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('GATETEST_NO_TELEMETRY=1 silences all writes', () => {
    const fp = tmpFile();
    process.env.GATETEST_NO_TELEMETRY = '1';
    try {
      const r = scanTelemetry.recordScanFindings(makeSummary(), { source: 'cli', filePath: fp });
      assert.equal(r.recorded, false);
      assert.equal(r.reason, 'opted-out');
      assert.ok(!fs.existsSync(fp), 'file should not be created when opted out');
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('.gatetest.json { telemetry:false } opts out', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-optout-'));
    fs.writeFileSync(path.join(dir, '.gatetest.json'), JSON.stringify({ telemetry: false }));
    try {
      assert.equal(scanTelemetry.telemetryEnabled(dir), false);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('telemetryEnabled follows TELEMETRY_DEFAULT with no env and no config', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-defon-'));
    try {
      assert.equal(scanTelemetry.telemetryEnabled(dir), scanTelemetry.TELEMETRY_DEFAULT === 'on');
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });
});

describe('telemetry-uploader — batch / drop / degrade', () => {
  function seed(fp, n) {
    const lines = [];
    for (let i = 0; i < n; i++) lines.push(JSON.stringify({ source: 'cli', n: i, modules: [] }));
    fs.writeFileSync(fp, lines.join('\n') + '\n', 'utf-8');
  }

  it('uploads a batch and drops uploaded lines on 2xx', async () => {
    const fp = tmpFile();
    seed(fp, 5);
    let posted = null;
    const _fetch = async (_url, opts) => { posted = JSON.parse(opts.body); return { status: 200 }; };
    try {
      const res = await uploader.flush({ filePath: fp, batchSize: 3, _fetch });
      assert.equal(res.uploaded, 3);
      assert.equal(res.remaining, 2);
      assert.equal(posted.records.length, 3);
      const left = fs.readFileSync(fp, 'utf-8').split('\n').filter(Boolean);
      assert.equal(left.length, 2);
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('keeps the buffer intact when the endpoint is unreachable', async () => {
    const fp = tmpFile();
    seed(fp, 4);
    const _fetch = async () => { throw new Error('ECONNREFUSED'); };
    try {
      const res = await uploader.flush({ filePath: fp, _fetch });
      assert.equal(res.uploaded, 0);
      assert.equal(res.remaining, 4);
      const left = fs.readFileSync(fp, 'utf-8').split('\n').filter(Boolean);
      assert.equal(left.length, 4, 'buffer must survive an unreachable endpoint');
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('keeps the buffer on a non-2xx (e.g. 503 persistence-unavailable)', async () => {
    const fp = tmpFile();
    seed(fp, 2);
    const _fetch = async () => ({ status: 503 });
    try {
      const res = await uploader.flush({ filePath: fp, _fetch });
      assert.equal(res.uploaded, 0);
      assert.equal(res.remaining, 2);
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('is a no-op when opted out', async () => {
    const fp = tmpFile();
    seed(fp, 3);
    process.env.GATETEST_NO_TELEMETRY = '1';
    let called = false;
    const _fetch = async () => { called = true; return { status: 200 }; };
    try {
      const res = await uploader.flush({ filePath: fp, _fetch });
      assert.equal(res.reason, 'opted-out');
      assert.equal(called, false);
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('empty buffer returns cleanly', async () => {
    const fp = tmpFile();
    try {
      const res = await uploader.flush({ filePath: fp, _fetch: async () => ({ status: 200 }) });
      assert.equal(res.uploaded, 0);
      assert.equal(res.reason, 'empty');
    } finally { fs.rmSync(fp, { force: true }); }
  });
});

// ---------------------------------------------------------------------------
// Central-store sanitizer — the defense-in-depth PII-rejection guard.
// ---------------------------------------------------------------------------
const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');

describe('scan-telemetry-sanitize — PII rejection', () => {
  const clean = {
    source: 'cli', suite: 'full', gateStatus: 'BLOCKED', durationMs: 100,
    totalErrors: 1, totalWarnings: 0,
    modules: [{ name: 'secrets', errors: 1, warnings: 0, soft: 0, status: 'failed' }],
  };

  it('accepts a clean anonymized record', () => {
    const r = sanitizeRecord(clean);
    assert.equal(r.ok, true);
    assert.equal(r.record.modules[0].name, 'secrets');
    assert.equal(r.record.moduleCount, 1);
  });

  it('REJECTS a record with a top-level path/content/message key', () => {
    for (const key of ['file', 'path', 'content', 'code', 'repo', 'repoUrl', 'url', 'message', 'line']) {
      const r = sanitizeRecord({ ...clean, [key]: 'anything' });
      assert.equal(r.ok, false, `should reject top-level ${key}`);
      assert.equal(r.reason, 'forbidden-key-present');
    }
  });

  it('REJECTS a record whose module entry carries a forbidden key', () => {
    const r = sanitizeRecord({
      ...clean,
      modules: [{ name: 'secrets', errors: 1, file: 'src/db.js', line: 14 }],
    });
    assert.equal(r.ok, false);
    assert.equal(r.reason, 'forbidden-key-in-module');
  });

  it('rejects non-objects and over-large module lists', () => {
    assert.equal(sanitizeRecord(null).ok, false);
    assert.equal(sanitizeRecord('x').ok, false);
    assert.equal(sanitizeRecord([]).ok, false);
    const many = { ...clean, modules: Array.from({ length: 201 }, (_, i) => ({ name: `m${i}` })) };
    assert.equal(sanitizeRecord(many).reason, 'too-many-modules');
  });

  it('coerces counts to non-negative integers and normalizes status', () => {
    const r = sanitizeRecord({
      ...clean,
      modules: [{ name: 'performance', errors: -5, warnings: 2.7, soft: 'x', status: 'weird' }],
    });
    assert.deepEqual(r.record.modules[0], { name: 'performance', errors: 0, warnings: 3, soft: 0, status: 'ok' });
  });
});

// ---------------------------------------------------------------------------
// Store + route structural wiring (DB path integration-tested at deploy).
// ---------------------------------------------------------------------------
const read_baseline = () => fs.readFileSync(path.join(__dirname, '..', 'website', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');

describe('scan-telemetry store + route — wiring', () => {
  const STORE = path.join(__dirname, '..', 'website', 'app', 'lib', 'scan-telemetry-store.ts');
  const ROUTE = path.join(__dirname, '..', 'website', 'app', 'api', 'telemetry', 'scan', 'route.ts');

  it('store imports the shared sanitizer and exports recordScanBatch', () => {
    const src = fs.readFileSync(STORE, 'utf8');
    assert.match(src, /scan-telemetry-sanitize/);
    assert.match(src, /export\s+async\s+function\s+recordScanBatch/);
    assert.match(src, /DATABASE_URL/); // graceful degradation guard present
  });

  it('store owns no DDL and asks the ledger before every query (schema behind = not-checked, no statement)', () => {
    const src = fs.readFileSync(STORE, 'utf8');
    assert.doesNotMatch(src, /CREATE\s+TABLE/i);
    assert.doesNotMatch(src, /ALTER\s+TABLE/i);
    assert.match(read_baseline(), /CREATE TABLE IF NOT EXISTS scan_findings/);
    for (const fn of ['export async function recordScanBatch', 'export async function readRuleNoiseRows']) {
      const body = src.slice(src.indexOf(fn));
      const gate = body.indexOf('requireSchema(1)');
      assert.ok(gate > 0, fn + ' asks the ledger');
      assert.ok(gate < body.indexOf('getDb()'), fn + ' asks before it opens a connection');
      assert.match(body.slice(gate, gate + 220), /if \(!gate\.ok\) return \{ ok: false,[^\n]*schema not checked: \$\{gate\.reason\}/);
    }
  });

  it('route exports POST, is rate-limited, and 503s on persistence-unavailable', () => {
    const src = fs.readFileSync(ROUTE, 'utf8');
    assert.match(src, /export\s+async\s+function\s+POST/);
    assert.match(src, /dbLimiter\(\{ namespace: "telemetry-scan", preset: "telemetry"/);
    assert.match(src, /503/);
    assert.match(src, /recordScanBatch/);
  });
});

// ---------------------------------------------------------------------------
// Per-rule fired / silenced counts — the flywheel leaderboard's input
// (the Fifty, move 07). Rule IDS and integers only.
// ---------------------------------------------------------------------------
describe('scan-telemetry — per-rule counts', () => {
  const withRules = () => ({
    gateStatus: 'BLOCKED', duration: 1, suite: 'quick', checks: { errors: 2, warnings: 1 },
    results: [{
      module: 'hardcodedUrl', status: 'failed', errors: 2, warnings: 1, softErrors: 0, checks: [
        { name: 'hardcoded-url:localhost:src/cfg.js:1', file: 'src/cfg.js', line: 1, passed: false, severity: 'error' },
        { name: 'hardcoded-url:localhost:src/other.js:9', file: 'src/other.js', line: 9, passed: false, severity: 'error' },
        { name: 'hardcoded-url:private-ip:src/net.js:3', file: 'src/net.js', line: 3, passed: false, severity: 'warning', suppressed: true, suppressReason: 'ignore-file' },
        { name: 'hardcoded-url:private-ip:src/net2.js:4', file: 'src/net2.js', line: 4, passed: false, severity: 'warning', suppressed: true, suppressReason: 'baseline' },
        { name: 'hardcoded-url:ok', passed: true },
        { name: 'weird rule with a space:src/x.js:2', file: 'src/x.js', line: 2, passed: false },
        { name: 'unmatched:src\\win\\path.js:7', file: 'src/win/path.js', line: 7, passed: false },
      ],
    }],
  });

  it('counts fired and silenced per rule id, with the file:line stripped', () => {
    const rec = scanTelemetry._buildRecord(withRules(), { source: 'cli' });
    assert.deepEqual(rec.rules, [
      { id: 'hardcoded-url:localhost', fired: 2, silenced: 0 },
      { id: 'hardcoded-url:private-ip', fired: 0, silenced: 1 },
    ]);
  });

  it('a baselined finding is "real, fix later", not a dismissal — never counted as silenced', () => {
    const rec = scanTelemetry._buildRecord(withRules(), { source: 'cli' });
    assert.equal(rec.rules.find((r) => r.id === 'hardcoded-url:private-ip').silenced, 1, 'only the ignore-file suppression');
  });

  it('an id that still carries a path separator or whitespace is dropped, not shipped', () => {
    const rec = scanTelemetry._buildRecord(withRules(), { source: 'cli' });
    const serialized = JSON.stringify(rec.rules);
    assert.ok(!/src[/\\]/.test(serialized), serialized);
    assert.ok(!serialized.includes('weird rule'), serialized);
  });

  it('a summary with no checks has an empty rules array, not a missing field', () => {
    assert.deepEqual(scanTelemetry._buildRecord(makeSummary(), { source: 'cli' }).rules, []);
  });
});

describe('scan-telemetry-sanitize — per-rule counts', () => {
  const base = { source: 'cli', suite: 'quick', gateStatus: 'BLOCKED', durationMs: 1, totalErrors: 1, totalWarnings: 0, modules: [] };

  it('accepts identifier-shaped rule ids with integer counts', () => {
    const r = sanitizeRecord({ ...base, rules: [{ id: 'secrets:commented-fallback', fired: 2, silenced: 1 }, { id: 'hardcoded-url:localhost', fired: '3', silenced: -1 }] });
    assert.equal(r.ok, true);
    assert.deepEqual(r.record.rules, [{ id: 'secrets:commented-fallback', fired: 2, silenced: 1 }, { id: 'hardcoded-url:localhost', fired: 0, silenced: 0 }]);
  });

  it('REJECTS a rule id that looks like a path or prose, and a rule carrying a forbidden key', () => {
    assert.equal(sanitizeRecord({ ...base, rules: [{ id: 'secrets:aws-key:src/db.js', fired: 1, silenced: 0 }] }).reason, 'rule-id-not-an-identifier');
    assert.equal(sanitizeRecord({ ...base, rules: [{ id: 'has a space', fired: 1, silenced: 0 }] }).reason, 'rule-id-not-an-identifier');
    assert.equal(sanitizeRecord({ ...base, rules: [{ id: 'secrets:aws-key', fired: 1, silenced: 0, file: 'x' }] }).reason, 'forbidden-key-in-rule');
  });

  it('a record without rules is still accepted (older clients) and gets an empty array', () => {
    const r = sanitizeRecord(base);
    assert.equal(r.ok, true);
    assert.deepEqual(r.record.rules, []);
  });
});

// ---------------------------------------------------------------------------
// Local-surface usage (the Fifty, move 51 WP5): a customer's CLI / MCP /
// Action / editor scans reach the same usage view as hosted ones, through the
// SAME consent-gated telemetry upload. The key only says whose row it is.
// ---------------------------------------------------------------------------
describe('local surfaces — surface detection (control pair for each signal)', () => {
  it('defaults to cli', () => {
    assert.equal(scanTelemetry.detectSurface({}, {}), 'cli');
    assert.equal(scanTelemetry.detectSurface({ source: 'cli' }, {}), 'cli');
    assert.equal(scanTelemetry.detectSurface(undefined, {}), 'cli');
  });

  it('mcp: an explicit surface, or the recorder source, says mcp', () => {
    assert.equal(scanTelemetry.detectSurface({ surface: 'mcp' }, {}), 'mcp');
    assert.equal(scanTelemetry.detectSurface({ source: 'mcp' }, {}), 'mcp');
    const src = fs.readFileSync(path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs'), 'utf8');
    assert.match(src, /source: 'mcp',\s*surface: 'mcp',/, 'the MCP server must pass the surface flag');
  });

  it('action: only the explicit env the Action sets — bare GITHUB_ACTIONS is plain CI, i.e. cli', () => {
    assert.equal(scanTelemetry.detectSurface({ source: 'cli' }, { GATETEST_SURFACE: 'action' }), 'action');
    const ciOnly = { GITHUB_ACTIONS: 'true', CI: 'true', GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1' };
    assert.equal(scanTelemetry.detectSurface({ source: 'cli' }, ciOnly), 'cli');
    const yml = fs.readFileSync(path.join(__dirname, '..', 'action.yml'), 'utf8');
    assert.match(yml, /echo "GATETEST_SURFACE=action" >> "\$GITHUB_ENV"/, 'action.yml must set the signal the engine reads');
  });

  it('vscode: the editor bridge env says vscode', () => {
    const bridge = require('../vscode-extension/engine/engine-bridge');
    assert.equal(bridge.EDITOR_SURFACE, 'vscode');
    const env = bridge.editorScanEnv({ PATH: '/bin' });
    assert.equal(env.PATH, '/bin', 'the rest of the environment is kept');
    assert.equal(scanTelemetry.detectSurface({ source: 'cli' }, env), 'vscode');
    assert.equal(bridge.editorScanEnv({}).GATETEST_SURFACE, 'vscode');
  });

  it('an unknown value is never trusted: it falls through to cli', () => {
    assert.equal(scanTelemetry.detectSurface({ surface: 'bogus' }, { GATETEST_SURFACE: 'evil/../x' }), 'cli');
    assert.equal(scanTelemetry.detectSurface({ source: 'website' }, {}), 'cli');
  });

  it('every record carries its surface', () => {
    const rec = scanTelemetry._buildRecord(makeSummary(), { source: 'cli', suite: 'quick', surface: 'mcp' }, {});
    assert.equal(rec.surface, 'mcp');
    assert.equal(scanTelemetry._buildRecord(makeSummary(), { source: 'cli' }, {}).surface, 'cli');
    assert.equal(scanTelemetry._buildRecord(makeSummary(), { source: 'cli' }, { GATETEST_SURFACE: 'action' }).surface, 'action');
  });

  it('the engine, the sanitizer and the ledger agree on the surface names', () => {
    const { LOCAL_SURFACES: sanitizerSet } = require('../website/app/lib/scan-telemetry-sanitize');
    const ledger = require('../website/app/lib/usage-ledger');
    assert.deepEqual([...scanTelemetry.SURFACES].sort(), [...sanitizerSet].sort());
    assert.deepEqual([...scanTelemetry.SURFACES].sort(), [...ledger.LOCAL_SURFACES].sort());
    for (const s of scanTelemetry.SURFACES) assert.ok(ledger.SURFACES.includes(s), `${s} must be a ledger surface`);
  });
});

describe('local surfaces — privacy invariant', () => {
  const FORBIDDEN = ['file', 'path', 'filepath', 'filePath', 'content', 'code', 'snippet', 'repo', 'repoUrl', 'repository', 'url', 'message', 'detail', 'line'];
  const RECORD_KEYS = ['durationMs', 'eventId', 'gateStatus', 'modules', 'rules', 'source', 'suite', 'surface', 'totalErrors', 'totalWarnings', 'ts'];

  it('PRIVACY INVARIANT: the upload record never gains a code, path, finding or repo key — surface and the random eventId are the only additions', () => {
    const summary = makeSummary();
    summary.results[0].checks = [{ name: 'secrets:aws-key', passed: false, severity: 'error', message: 'key at src/db.js:14', file: 'src/db.js', line: 14, repo: 'o/r' }];
    const rec = scanTelemetry._buildRecord(summary, { source: 'cli', suite: 'full', surface: 'action' }, {});
    assert.deepEqual(Object.keys(rec).sort(), RECORD_KEYS, 'adding a field to the record is a privacy decision: update this list on purpose');
    for (const k of FORBIDDEN) assert.ok(!(k in rec), `record must not carry ${k}`);
    const serialized = JSON.stringify(rec);
    assert.ok(!serialized.includes('src/db.js') && !serialized.includes('o/r'), serialized);
    // The first-run notice prints this list, so it follows automatically.
    assert.deepEqual(scanTelemetry.recordFieldNames().record.sort(), RECORD_KEYS);
  });

  it('PRIVACY INVARIANT: a usage row from a local surface leaves repo null, whatever the record says', () => {
    const { usageEventForLocalRecord, normalizeUsageEvent } = require('../website/app/lib/usage-ledger');
    const key = { id: 'k1', customer_email: 'a@b.co' };
    const clean = sanitizeRecord({ source: 'cli', surface: 'vscode', suite: 'quick', gateStatus: 'PASSED', durationMs: 5, totalErrors: 0, totalWarnings: 2, modules: [{ name: 'secrets', errors: 0, warnings: 2, soft: 0, status: 'ok' }] });
    const ev = usageEventForLocalRecord(clean.record, key);
    assert.equal(ev.repo, null);
    assert.equal(normalizeUsageEvent(ev).repo, null);
    assert.equal(ev.aiCalls, 0);
    // A record that tries to name a repo is rejected before it can reach the ledger.
    assert.equal(sanitizeRecord({ source: 'cli', repo: 'o/r', modules: [] }).ok, false);
  });
});

describe('local surfaces — uploader sends the key iff it is set, on the same gated upload', () => {
  const KEY = 'gt_live_' + 'a'.repeat(32);
  let saved;
  beforeEach(() => { saved = process.env.GATETEST_API_KEY; delete process.env.GATETEST_API_KEY; });
  afterEach(() => { if (saved === undefined) delete process.env.GATETEST_API_KEY; else process.env.GATETEST_API_KEY = saved; });

  function seedOne(fp) { fs.writeFileSync(fp, JSON.stringify({ source: 'cli', surface: 'cli', modules: [] }) + '\n', 'utf-8'); }

  async function upload(env, opts = {}) {
    const fp = tmpFile();
    seedOne(fp);
    const calls = [];
    const _fetch = async (url, init) => { calls.push({ url, headers: init.headers }); return { status: 200 }; };
    Object.assign(process.env, env);
    try {
      const res = await uploader.flush({ filePath: fp, _fetch, ...opts });
      return { res, calls };
    } finally { fs.rmSync(fp, { force: true }); }
  }

  it('key set -> one upload with Authorization: Bearer <key>', async () => {
    const { res, calls } = await upload({ GATETEST_API_KEY: KEY });
    assert.equal(res.uploaded, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].headers.Authorization, `Bearer ${KEY}`);
  });

  it('key unset -> the same upload, no Authorization header', async () => {
    const { res, calls } = await upload({});
    assert.equal(res.uploaded, 1);
    assert.equal(calls.length, 1);
    assert.equal('Authorization' in calls[0].headers, false);
  });

  it('telemetry off + key set -> NO upload at all (the consent gate is the only decision)', async () => {
    const { res, calls } = await upload({ GATETEST_API_KEY: KEY, GATETEST_NO_TELEMETRY: '1' });
    assert.equal(res.reason, 'opted-out');
    assert.equal(calls.length, 0);
  });

  it('the key is never sent to a host other than gatetest.io (self-hosted ingest)', async () => {
    const { calls } = await upload(
      { GATETEST_API_KEY: KEY, GATETEST_TELEMETRY_ALLOW_HOST: '1' },
      { url: 'https://ingest.example.com/api/telemetry/scan' },
    );
    delete process.env.GATETEST_TELEMETRY_ALLOW_HOST;
    assert.equal(calls.length, 1, 'the upload itself still goes to the self-hoster');
    assert.equal('Authorization' in calls[0].headers, false);
  });

  it('a key that is not one printable token is dropped, not sent', () => {
    const target = { host: uploader.TELEMETRY_HOST };
    assert.equal(uploader.resolveUploadKey({ GATETEST_API_KEY: KEY }, target), KEY);
    assert.equal(uploader.resolveUploadKey({ GATETEST_API_KEY: `${KEY}\nX-Evil: 1` }, target), null);
    assert.equal(uploader.resolveUploadKey({ GATETEST_API_KEY: '   ' }, target), null);
    assert.equal(uploader.resolveUploadKey({}, target), null);
  });
});

// The route is transpiled with the vendored typescript (the harness of
// tests/admin-honest-states.test.js) and run for real; the ledger is the real
// module with a recording stand-in for the database.
describe('local surfaces — POST /api/telemetry/scan writes a usage row only for a valid key', () => {
  const Module = require('node:module');
  const WEB = path.join(__dirname, '..', 'website');
  const APP = path.join(WEB, 'app');
  const ROUTE_FILE = path.join(APP, 'api', 'telemetry', 'scan', 'route.ts');

  function loadRoute(mocks, file = ROUTE_FILE) {
    const ts = require(path.join(WEB, 'node_modules', 'typescript', 'lib', 'typescript.js'));
    const { outputText } = ts.transpileModule(fs.readFileSync(file, 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020, esModuleInterop: true },
      fileName: file,
    });
    const m = new Module(file, module);
    m.filename = file;
    m.paths = Module._nodeModulePaths(path.dirname(file));
    const realRequire = m.require.bind(m);
    m.require = (id) => (Object.prototype.hasOwnProperty.call(mocks, id) ? mocks[id] : realRequire(id));
    m._compile(outputText, file);
    return m.exports;
  }

  /** A tagged-template Neon stand-in that records each usage_events INSERT. */
  function ledgerSql({ failInsert = false } = {}) {
    const inserts = [];
    const booked = new Set(); // the unique partial index (account_key, source_event_id) WHERE source_event_id IS NOT NULL
    const sql = async (strings, ...vals) => {
      if (/INSERT INTO usage_events/.test(strings.join('?'))) {
        if (failInsert) throw new Error('ledger down');
        const sourceEventId = vals[vals.length - 1];
        if (sourceEventId !== null) {
          const k = `${vals[1]}|${sourceEventId}`;
          if (booked.has(k)) return []; // ON CONFLICT DO NOTHING -> no RETURNING row
          booked.add(k);
        }
        inserts.push(vals);
        return [{ id: inserts.length }];
      }
      return [];
    };
    sql.inserts = inserts;
    return sql;
  }

  const KEY_ROW = { id: 'key-1', customer_email: 'owner@example.test' };
  const record = (over = {}) => ({
    source: 'cli', surface: 'mcp', suite: 'quick', gateStatus: 'BLOCKED', durationMs: 90,
    totalErrors: 2, totalWarnings: 3, modules: [{ name: 'secrets', errors: 2, warnings: 3, soft: 0, status: 'failed' }], rules: [], ...over,
  });

  function build({ auth, store, sql }) {
    const ledger = require(path.join(APP, 'lib', 'usage-ledger.js'));
    const calls = { auth: 0, usage: 0, install: [] };
    const route = loadRoute({
      'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200, headers: init.headers || {} }) } },
      '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => store },
      '@/app/lib/api-key': { authenticateTelemetryKey: async () => { calls.auth++; return auth; } },
      '@/app/lib/scan-telemetry-sanitize': require(path.join(APP, 'lib', 'scan-telemetry-sanitize.js')),
      '@/app/lib/adoption-events': {
        recordLocalInstall: async (input) => { calls.install.push(input); return { state: 'recorded' }; },
      },
      '@/app/lib/usage-ledger': {
        recordLocalSurfaceUsage: (input) => { calls.usage++; return ledger.recordLocalSurfaceUsage(input, { sql }); },
      },
      '@/app/lib/db-rate-limit': {
        dbLimiter: () => ({ guard: async () => ({ allowed: true }) }),
      },
    });
    return { POST: route.POST, calls };
  }

  const request = (body, headers = {}) => ({
    headers: new Headers(headers),
    json: async () => body,
  });
  const STORE_OK = { ok: true, accepted: 1, rejected: 0, rulesRefused: 2 };

  it('valid key -> exactly one usage row: right surface, repo null, ai_calls 0, identity from the key', async () => {
    const sql = ledgerSql();
    const { POST, calls } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    const res = await POST(request({ records: [record()] }, { authorization: 'Bearer gt_live_x' }));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(sql.inserts.length, 1);
    const v = sql.inserts[0]; // occurred_at, account_key, surface, repo, suite, modules_run, findings_total, findings_blocking, ai_calls, ...
    assert.match(v[1], /^em:[0-9a-f]{64}$/);
    assert.equal(v[2], 'mcp');
    assert.equal(v[3], null, 'repo must be null');
    assert.equal(v[4], 'quick');
    assert.equal(v[5], 1);
    assert.equal(v[6], 5);
    assert.equal(v[7], 2);
    assert.equal(v[8], 0);
    assert.deepEqual(res.body.usage, { state: 'written', written: 1 });
  });

  it('invalid key -> telemetry accepted exactly as today, zero usage rows', async () => {
    const sql = ledgerSql();
    const { POST, calls } = build({ auth: { ok: false, status: 401, error: 'Invalid API key' }, store: STORE_OK, sql });
    const res = await POST(request({ records: [record()] }, { authorization: 'Bearer gt_live_bad' }));
    assert.equal(res.status, 200);
    assert.equal(res.body.accepted, 1);
    assert.equal(calls.auth, 1);
    assert.equal(calls.usage, 0, 'no usage write is even attempted');
    assert.equal(sql.inserts.length, 0);
    assert.equal(res.body.usage.state, 'not_checked');
  });

  it('no key at all -> anonymous path unchanged: no auth lookup, no usage, no usage field', async () => {
    const sql = ledgerSql();
    const { POST, calls } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    const res = await POST(request({ records: [record()] }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body, { ok: true, accepted: 1, rejected: 0, rulesRefused: 2 });
    assert.equal(calls.auth, 0);
    assert.equal(sql.inserts.length, 0);
    assert.deepEqual(calls.install, [], 'no install id on the upload -> nothing is counted as an install');
  });

  it('an upload with an install id books the install from the SANITIZED records, after the telemetry persisted (GT-D.1)', async () => {
    const { POST, calls } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql: ledgerSql() });
    const id = '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f';
    const res = await POST(request({ records: [record(), { repo: 'o/r', surface: 'cli' }], installId: id }));
    assert.equal(res.status, 200);
    assert.deepEqual(res.body.install, { state: 'recorded' });
    assert.equal(calls.install.length, 1);
    assert.equal(calls.install[0].installId, id);
    assert.deepEqual(calls.install[0].records.map((r) => r.surface), ['mcp'], 'the record carrying a repo was rejected, never passed on');
  });

  it('a store that did not persist (503) counts no install, so the re-send cannot double-count', async () => {
    const { POST, calls } = build({ auth: { ok: true, key: KEY_ROW }, store: { ok: false, accepted: 0, rejected: 0, reason: 'persistence-unavailable' }, sql: ledgerSql() });
    const res = await POST(request({ records: [record()], installId: '0d9f6a1e-5b3c-4e2a-9f10-6a7b8c9d0e1f' }));
    assert.equal(res.status, 503);
    assert.deepEqual(calls.install, []);
  });

  it('valid key but the ledger write fails -> response still succeeds, one warning, three-state says failed', async () => {
    const sql = ledgerSql({ failInsert: true });
    const warns = [];
    const realWarn = console.warn;
    console.warn = (...a) => warns.push(a.join(' '));
    let res;
    try {
      const { POST } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
      res = await POST(request({ records: [record(), record({ surface: 'cli' })] }, { 'x-api-key': 'gt_live_x' }));
    } finally { console.warn = realWarn; }
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(res.body.accepted, 1);
    assert.deepEqual(res.body.usage, { state: 'failed', written: 0 });
    assert.equal(warns.filter((w) => w.includes('[usage-ledger]')).length, 1, `two records, one warning: ${warns.join(' | ')}`);
  });

  it('a store that did not persist (503) writes no usage row, so the client re-send cannot double-count', async () => {
    const sql = ledgerSql();
    const { POST, calls } = build({ auth: { ok: true, key: KEY_ROW }, store: { ok: false, accepted: 0, rejected: 0, reason: 'persistence-unavailable' }, sql });
    const res = await POST(request({ records: [record()] }, { authorization: 'Bearer gt_live_x' }));
    assert.equal(res.status, 503);
    assert.equal(calls.usage, 0);
    assert.equal(sql.inserts.length, 0);
  });

  it('a record the sanitizer rejects (carries a repo) never becomes a usage row', async () => {
    const sql = ledgerSql();
    const { POST } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    await POST(request({ records: [record({ repo: 'o/r' })] }, { authorization: 'Bearer gt_live_x' }));
    assert.equal(sql.inserts.length, 0);
  });

  it('a record from an older client with no surface is booked under its source', async () => {
    const sql = ledgerSql();
    const { POST } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    const old = record({ source: 'mcp' });
    delete old.surface;
    await POST(request({ records: [old] }, { authorization: 'Bearer gt_live_x' }));
    assert.equal(sql.inserts[0][2], 'mcp');
  });

  // ── KI #116 gap 4: a re-sent batch must not double-book ────────────────────
  const EVENT_A = '3f2b8c1e-5a47-4d9e-9b0a-1c2d3e4f5a6b';
  const EVENT_B = '9d8c7b6a-1f2e-4a3b-8c4d-5e6f7a8b9c0d';

  it('IDEMPOTENT: the same record uploaded twice books ONE row (control: a different eventId books a second)', async () => {
    const sql = ledgerSql();
    const { POST } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    const send = (id) => POST(request({ records: [record({ eventId: id })] }, { authorization: 'Bearer gt_live_x' }));
    const first = await send(EVENT_A);
    assert.deepEqual(first.body.usage, { state: 'written', written: 1 });
    const again = await send(EVENT_A);
    assert.equal(sql.inserts.length, 1, 'the re-send inserted nothing');
    assert.deepEqual(again.body.usage, { state: 'written', written: 0, duplicates: 1 });
    await send(EVENT_B);
    assert.equal(sql.inserts.length, 2, 'a different scan is a different row');
    assert.equal(sql.inserts[0][sql.inserts[0].length - 1], EVENT_A, 'the id is what the row is keyed on');
  });

  it('IDEMPOTENT: a record with no eventId (older client) is still booked every time — never silently dropped', async () => {
    const sql = ledgerSql();
    const { POST } = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    await POST(request({ records: [record()] }, { authorization: 'Bearer gt_live_x' }));
    await POST(request({ records: [record()] }, { authorization: 'Bearer gt_live_x' }));
    assert.equal(sql.inserts.length, 2);
    assert.equal(sql.inserts[0][sql.inserts[0].length - 1], null);
  });

  it('IDEMPOTENT: the same id under another account is that account\'s own row (the index is per account)', async () => {
    const sql = ledgerSql();
    const a = build({ auth: { ok: true, key: KEY_ROW }, store: STORE_OK, sql });
    const b = build({ auth: { ok: true, key: { id: 'key-2', customer_email: 'other@example.test' } }, store: STORE_OK, sql });
    await a.POST(request({ records: [record({ eventId: EVENT_A })] }, { authorization: 'Bearer gt_live_x' }));
    await b.POST(request({ records: [record({ eventId: EVENT_A })] }, { authorization: 'Bearer gt_live_y' }));
    assert.equal(sql.inserts.length, 2);
  });

  it('the schema migration is idempotent SQL: ADD COLUMN IF NOT EXISTS + a unique partial index + ON CONFLICT DO NOTHING', () => {
    const src = fs.readFileSync(path.join(APP, 'lib', 'usage-ledger.js'), 'utf8');
    // The DDL is the baseline's (ADR-003); the writer keeps the idempotent insert.
    const baseline = fs.readFileSync(path.join(APP, '..', 'migrations', 'schema', '0001_baseline.sql'), 'utf8');
    assert.match(baseline, /ADD COLUMN IF NOT EXISTS source_event_id TEXT/);
    assert.match(baseline, /CREATE UNIQUE INDEX IF NOT EXISTS idx_usage_events_source_event ON usage_events \(account_key, source_event_id\) WHERE source_event_id IS NOT NULL/);
    assert.match(src, /ON CONFLICT DO NOTHING\s+RETURNING id/);
  });

  // ── KI #116 gap 2: gtmcp_ keys book rows ───────────────────────────────────
  const MCP_KEY = 'gtmcp_' + 'ab'.repeat(32);

  /** api-key.ts for real, with the DB stand-in behind mcp_subscriptions. */
  function mcpAuth(rows) {
    const queries = [];
    const sql = async (strings, ...vals) => {
      const text = strings.join('?');
      queries.push(text);
      return /FROM mcp_subscriptions/.test(text) ? rows.filter((r) => r.api_key_hash === vals[0]) : [];
    };
    const mod = loadRoute({ './db': { getDb: () => sql } }, path.join(APP, 'lib', 'api-key.ts'));
    return { ...mod, queries };
  }
  const SUB = (over = {}) => ({ api_key_hash: require('../website/app/lib/credential-hash').hashCredential(MCP_KEY), stripe_subscription_id: 'sub_1', status: 'active', customer_email: 'Owner@Example.test', ...over });
  const asReq = (headers) => ({ headers: new Headers(headers) });

  it('gtmcp_: a valid active subscription key resolves to the customer e-mail identity', async () => {
    const auth = mcpAuth([SUB()]);
    const res = await auth.authenticateTelemetryKey(asReq({ authorization: `Bearer ${MCP_KEY}` }));
    assert.equal(res.ok, true);
    assert.equal(res.key.customer_email, 'Owner@Example.test');
    // ...and that is the SAME ledger identity a gt_live_ key for the same e-mail books under.
    const ledger = require(path.join(APP, 'lib', 'usage-ledger.js'));
    const mcpEvent = ledger.usageEventForLocalRecord({ surface: 'mcp', suite: 'quick', moduleCount: 1 }, res.key);
    const restEvent = ledger.usageEventForLocalRecord({ surface: 'mcp', suite: 'quick', moduleCount: 1 }, KEY_ROW_FOR('owner@example.test'));
    assert.match(mcpEvent.accountKey, /^em:[0-9a-f]{64}$/);
    assert.equal(mcpEvent.accountKey, restEvent.accountKey);
    assert.ok(!JSON.stringify(res).includes(MCP_KEY), 'the key never comes back out');
  });
  function KEY_ROW_FOR(email) { return { id: 'k', customer_email: email }; }

  it('gtmcp_: unknown, canceled and past_due keys fail like an invalid gt_live_ key', async () => {
    for (const rows of [[], [SUB({ status: 'canceled' })], [SUB({ status: 'past_due' })]]) {
      const res = await mcpAuth(rows).authenticateTelemetryKey(asReq({ authorization: `Bearer ${MCP_KEY}` }));
      assert.equal(res.ok, false, JSON.stringify(rows));
    }
  });

  it('gtmcp_: the REST authenticateApiKey is NOT widened — it still rejects a gtmcp_ key without any lookup', async () => {
    const auth = mcpAuth([SUB()]);
    const res = await auth.authenticateApiKey(asReq({ authorization: `Bearer ${MCP_KEY}` }));
    assert.deepEqual([res.ok, res.status], [false, 401]);
    assert.equal(auth.queries.length, 0, 'no database was consulted');
  });

  it('gtmcp_: a gt_live_ key still goes to the REST lookup, not the subscription table', async () => {
    const auth = mcpAuth([SUB()]);
    const res = await auth.authenticateTelemetryKey(asReq({ authorization: 'Bearer gt_live_' + 'x'.repeat(32) }));
    assert.equal(res.ok, false);
    assert.ok(auth.queries.every((q) => !/mcp_subscriptions/.test(q)), 'only the api_keys table was read');
  });

  it('gtmcp_ end to end: a valid MCP key books one em: row; an invalid one is accepted as telemetry with no row', async () => {
    const real = mcpAuth([SUB()]);
    const sql = ledgerSql();
    const run = (key) => {
      const ledger = require(path.join(APP, 'lib', 'usage-ledger.js'));
      const route = loadRoute({
        'next/server': { NextResponse: { json: (body, init = {}) => ({ body, status: init.status ?? 200 }) } },
        '@/app/lib/scan-telemetry-store': { recordScanBatch: async () => STORE_OK },
        '@/app/lib/api-key': real,
        '@/app/lib/scan-telemetry-sanitize': require(path.join(APP, 'lib', 'scan-telemetry-sanitize.js')),
        '@/app/lib/adoption-events': { recordLocalInstall: async () => ({ state: 'no_install_id' }) },
        '@/app/lib/usage-ledger': { recordLocalSurfaceUsage: (input) => ledger.recordLocalSurfaceUsage(input, { sql }) },
        '@/app/lib/db-rate-limit': { dbLimiter: () => ({ guard: async () => ({ allowed: true }) }) },
      });
      return route.POST(request({ records: [record({ eventId: EVENT_A })] }, { authorization: `Bearer ${key}` }));
    };
    const bad = await run('gtmcp_' + '00'.repeat(32));
    assert.equal(bad.status, 200);
    assert.equal(bad.body.accepted, 1);
    assert.equal(bad.body.usage.state, 'not_checked');
    assert.equal(sql.inserts.length, 0);
    const good = await run(MCP_KEY);
    assert.deepEqual(good.body.usage, { state: 'written', written: 1 });
    assert.equal(sql.inserts.length, 1);
    assert.match(sql.inserts[0][1], /^em:[0-9a-f]{64}$/);
  });
});

// ---------------------------------------------------------------------------
// KI #116 gap 4 (engine + sanitizer half): the per-scan eventId
// ---------------------------------------------------------------------------
describe('local surfaces — eventId (idempotency key)', () => {
  const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

  it('every record carries a fresh random UUID, and nothing else about it is derived from the scan', () => {
    const a = scanTelemetry._buildRecord(makeSummary(), { source: 'cli' }, {});
    const b = scanTelemetry._buildRecord(makeSummary(), { source: 'cli' }, {});
    assert.match(a.eventId, UUID);
    assert.notEqual(a.eventId, b.eventId, 'same scan content, different id: it is random, not a hash of anything');
  });

  it('the sanitizer keeps a UUID and drops anything else (it cannot carry text)', () => {
    const { sanitizeRecord } = require('../website/app/lib/scan-telemetry-sanitize');
    const ok = sanitizeRecord({ source: 'cli', eventId: '3F2B8C1E-5A47-4D9E-9B0A-1C2D3E4F5A6B', modules: [] });
    assert.equal(ok.record.eventId, '3f2b8c1e-5a47-4d9e-9b0a-1c2d3e4f5a6b');
    for (const bad of ['not-a-uuid', '/etc/passwd', 'src/db.js', 42, null, '3f2b8c1e-5a47-4d9e-9b0a-1c2d3e4f5a6b; DROP']) {
      const r = sanitizeRecord({ source: 'cli', eventId: bad, modules: [] });
      assert.equal(r.ok, true);
      assert.ok(!('eventId' in r.record), `dropped: ${String(bad)}`);
    }
  });

  it('a buffered line keeps its id across the re-send (the id is written once, at record time)', () => {
    const fp = tmpFile();
    try {
      scanTelemetry.recordScanFindings(makeSummary(), { source: 'cli', filePath: fp });
      const [line] = fs.readFileSync(fp, 'utf8').trim().split('\n');
      assert.match(JSON.parse(line).eventId, UUID);
    } finally { fs.rmSync(fp, { force: true }); }
  });
});

// ---------------------------------------------------------------------------
// KI #116 gap 1: the editor extension records through the engine's own path
// ---------------------------------------------------------------------------
describe('local surfaces — vscode call site (control pair: on records one vscode row, off records none)', () => {
  const bridge = require('../vscode-extension/engine/engine-bridge');
  const ROOT = path.resolve(__dirname, '..');
  const entry = bridge.resolveEngineEntry({ configuredPath: ROOT }).entry;
  let saved;
  beforeEach(() => { saved = { off: process.env.GATETEST_NO_TELEMETRY, on: process.env.GATETEST_TELEMETRY }; delete process.env.GATETEST_NO_TELEMETRY; delete process.env.GATETEST_TELEMETRY; });
  afterEach(() => {
    for (const [k, v] of [['GATETEST_NO_TELEMETRY', saved.off], ['GATETEST_TELEMETRY', saved.on]]) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
  });

  const lines = (fp) => (fs.existsSync(fp) ? fs.readFileSync(fp, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);

  it('telemetry on -> exactly one record, surface vscode, through the engine recorder', () => {
    const fp = tmpFile();
    try {
      const out = bridge.recordEditorScan({ entry, root: makeTempDir('gt-editor-root-'), suite: 'quick', summary: makeSummary(), filePath: fp, flush: false });
      assert.equal(out.state, 'recorded');
      const rows = lines(fp);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].surface, 'vscode');
      assert.equal(rows[0].suite, 'quick');
      assert.deepEqual(Object.keys(rows[0]).sort(), ['durationMs', 'eventId', 'gateStatus', 'modules', 'rules', 'source', 'suite', 'surface', 'totalErrors', 'totalWarnings', 'ts'],
        'the editor adds no key the CLI record lacks');
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('GATETEST_NO_TELEMETRY=1 -> no record, and the result says opted-out (not a fake success)', () => {
    const fp = tmpFile();
    process.env.GATETEST_NO_TELEMETRY = '1';
    try {
      const out = bridge.recordEditorScan({ entry, root: makeTempDir('gt-editor-root-'), suite: 'quick', summary: makeSummary(), filePath: fp, flush: false });
      assert.equal(out.state, 'opted-out');
      assert.deepEqual(lines(fp), []);
    } finally { fs.rmSync(fp, { force: true }); }
  });

  it('an engine that cannot record says not_checked instead of reporting success', () => {
    const out = bridge.recordEditorScan({ entry: path.join(os.tmpdir(), 'nowhere', 'index.js'), root: makeTempDir('gt-editor-root-'), summary: makeSummary(), flush: false });
    assert.equal(out.state, 'not_checked');
    assert.match(out.reason, /@gatetest\/cli/);
  });

  it('the call sites exist: the worker records after runSuite, the extension starts it with editorScanEnv()', () => {
    const worker = fs.readFileSync(path.join(ROOT, 'vscode-extension', 'engine', 'engine-worker.js'), 'utf8');
    assert.match(worker, /\.runSuite\([\s\S]*?recordEditorScan\(/, 'recorded after the suite ran');
    const ext = fs.readFileSync(path.join(ROOT, 'vscode-extension', 'src', 'extension.ts'), 'utf8');
    assert.match(ext, /engine-worker\.js'\), \{ workerData: data, env: bridge\.editorScanEnv\(\) \}/, 'the SCAN worker gets the vscode surface env');
  });
});
