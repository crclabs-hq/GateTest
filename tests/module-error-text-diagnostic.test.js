/**
 * A caught error's text never reaches a customer-readable field of a check.
 *
 * Defect: engine modules wrote `Failed to check security headers: ${err.message}` into a check's
 * message. On a hosted scan that sentence reached the customer carrying provider error bodies
 * ("API 401: invalid x-api-key", a vendor name) and runtime text ("Cannot read properties of
 * undefined", "socket hang up", "Protocol error (Page.navigate)"). The rule, defined in
 * src/core/diagnostic.js: `message` is an authored sentence; the raw text is the check's separate
 * `diagnostic` (capped at 500 characters), printed by the CLI and dropped by hosted serializers.
 *
 * Part 1 walks the source and fails on the shape (with a positive control for every form).
 * Part 2 forces the failure path of eight modules and checks the token is only in `diagnostic`.
 */

'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { makeTempDir } = require('./helpers/tmp-dir');
const { diagnosticText, failureDetails, splitDiagnostics, DIAGNOSTIC_MAX } = require('../src/core/diagnostic');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------------------------------
// Part 1: the source walk
// ---------------------------------------------------------------------------------------------
const ID = '(?:[A-Za-z_]*(?:err|Err|error|Error|ex|exc)|e)';
const RAW = new RegExp(`\\b${ID}\\.(?:message|stack)\\b|\\bString\\(\\s*${ID}\\s*\\)|\\$\\{\\s*[A-Za-z_]*(?:err|Err|error|Error|ex|exc)\\s*\\}`);
const SINK = /(?<![.\w$])(?:message|details|suggestion|title|reason|fix|explanation)\s*:|_notChecked\(|addNotChecked\(|details\.push\(|addCheck\(|notes\.push\(/;
const SAFE = /failureDetails\(|diagnosticText\(|splitDiagnostics\(|new Error\(|(?<![.\w$])diagnostic\s*:|console\.(?:error|warn|log)\(/;

/** The lines of `src` where a caught error's text flows into a customer-readable slot. */
function leaks(src) {
  const out = [];
  src.split(/\r?\n/).forEach((line, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    if (RAW.test(line) && SINK.test(line) && !SAFE.test(line)) out.push({ line: i + 1, text: line.trim() });
  });
  return out;
}

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walk(full, out);
    else if (/\.(?:js|cjs|mjs)$/.test(e.name)) out.push(full);
  }
  return out;
}

const WALKED = [
  ...walk(path.join(ROOT, 'src', 'modules')),
  ...['src/core/reliability/url-prober.js', 'src/core/fix-proof.js', 'src/core/test-impact.js'].map((f) => path.join(ROOT, f)),
];

const OWNED = 'owned by an open branch';
/** Whole files another open branch owns. The list shrinks as those branches merge. */
const ALLOWED_FILES = new Map([
  ['src/modules/live-crawler-http-engine.js', OWNED],
  ['src/modules/live-crawler-http-helpers.js', OWNED],
  ['src/modules/secrets.js', OWNED],
]);
/** Single lines that are not a caught exception's text: [file, substring of the line, reason]. */
const ALLOWED_LINES = [
  ['src/modules/cron-expression.js', 'has invalid value', 'err is the validator\'s own authored string, not a caught exception'],
  ['src/modules/syntax.js', 'message: err.message', 'the parser message about the customer\'s own file IS the finding'],
  ['src/modules/runtime-errors.js', 'Uncaught JS error', 'the customer page\'s own uncaught error event is the finding'],
  ['src/modules/runtime-errors.js', 'details: e.stack', 'the customer page\'s own stack is the finding'],
  ['src/modules/runtime-errors.js', 'message: err && err.message', 'the customer page\'s own pageerror event'],
  ['src/modules/explorer.js', 'jsErrors.push', 'the customer page\'s own pageerror event'],
  ['src/modules/live-crawler-browser-engine.js', 'jsErrors.push', 'the customer page\'s own pageerror event'],
  ['src/modules/visual-regression.js', '(${viewport.name}): ${err.message}`);', 'in the err.refused branch the message is accessBlock\'s own authored refusal sentence, not an exception'],
  ['src/modules/estate-helpers.js', 'done({ error: { code', 'a probe\'s own socket error object, carried as evidence of the host probed; follow-up'],
];

describe('the source walk: a caught error\'s text is a diagnostic, never part of a message', () => {
  const POSITIVE = [
    ['.message in a message', "result.addCheck('x', false, { message: `Failed: ${err.message}` });"],
    ['.message with a fallback', "result.addCheck('x', false, { message: `Failed: ${err.message || err}` });"],
    ['.stack in details', 'details: e.stack,'],
    ['String(err) in a suggestion', "suggestion: 'Retry: ' + String(err),"],
    ['template ${err} in a title', 'title: `AI call failed: ${err}`,'],
    ['a _notChecked reason', "this._notChecked(result, `Browser launch failed (${err.message})`);"],
    ['a named error identifier', 'message: `Could not read: ${fetchErr.message}`,'],
  ];
  for (const [name, snippet] of POSITIVE) {
    it(`POSITIVE: flags ${name}`, () => assert.strictEqual(leaks(snippet).length, 1, snippet));
  }
  const QUIET = [
    ['the helper', "...failureDetails('Could not fetch the homepage.', err),"],
    ['the diagnostic slot', 'diagnostic: diagnosticText(err),'],
    ['a rethrown Error', 'reject(new Error(`Parse error: ${err.message}`));'],
    ['a comment', '// message: err.message would leak'],
    ['an authored message', "message: 'Could not fetch the homepage.',"],
    ['a loop variable', "message: `${list.map((e) => e.name).join(',')}`,"],
  ];
  for (const [name, snippet] of QUIET) {
    it(`CONTROL: stays quiet for ${name}`, () => assert.strictEqual(leaks(snippet).length, 0, snippet));
  }

  it('the walk covered the modules directory', () => {
    assert.ok(WALKED.length > 100, `only ${WALKED.length} files walked`);
  });

  it('no module puts a caught error\'s text into a customer-readable field', () => {
    const found = [];
    for (const file of WALKED) {
      const rel = path.relative(ROOT, file).split(path.sep).join('/');
      if (ALLOWED_FILES.has(rel)) continue;
      for (const hit of leaks(fs.readFileSync(file, 'utf8'))) {
        if (ALLOWED_LINES.some(([f, sub]) => f === rel && hit.text.includes(sub))) continue;
        found.push(`${rel}:${hit.line}: ${hit.text.slice(0, 120)}`);
      }
    }
    assert.deepStrictEqual(found, [], `put the raw text in failureDetails(sentence, err) / diagnosticText(err):\n${found.join('\n')}`);
  });

  it('every allow-list entry still matches something (a stale entry hides nothing)', () => {
    for (const [rel] of ALLOWED_FILES) assert.ok(fs.existsSync(path.join(ROOT, rel)), rel);
    for (const [rel, sub] of ALLOWED_LINES) {
      const text = fs.readFileSync(path.join(ROOT, rel), 'utf8');
      assert.ok(text.includes(sub), `${rel} no longer contains "${sub}"`);
    }
  });
});

describe('src/core/diagnostic.js', () => {
  it('keeps the authored sentence as the message and the raw text as the diagnostic', () => {
    const d = failureDetails('Could not fetch.', new Error('ZZ_RAW_TOKEN_42 at /opt/x'), { severity: 'info', message: 'ignored' });
    assert.strictEqual(d.message, 'Could not fetch.');
    assert.strictEqual(d.diagnostic, 'ZZ_RAW_TOKEN_42 at /opt/x');
    assert.strictEqual(d.severity, 'info');
  });
  it('caps the diagnostic and omits it when there is nothing to show', () => {
    assert.ok(diagnosticText(new Error('x'.repeat(5000))).length <= DIAGNOSTIC_MAX);
    assert.ok(!('diagnostic' in failureDetails('s', undefined)));
    assert.ok(!('diagnostic' in failureDetails('s', new Error(''))));
    assert.strictEqual(diagnosticText('plain string'), 'plain string');
  });
  it('moves per-entry raw text out of a details list', () => {
    const r = splitDiagnostics([{ url: 'a', error: 'boom 1' }, { url: 'b', error: 'boom 1' }, { url: 'c' }]);
    assert.deepStrictEqual(r.details, [{ url: 'a' }, { url: 'b' }, { url: 'c' }]);
    assert.strictEqual(r.diagnostic, 'boom 1');
    assert.ok(!('diagnostic' in splitDiagnostics([{ url: 'a' }])));
  });
});

// ---------------------------------------------------------------------------------------------
// Part 2: forced failure paths
// ---------------------------------------------------------------------------------------------
const TOKEN = 'ZZ_RAW_TOKEN_42 at /opt/x';

function recorder() {
  return { checks: [], addCheck(name, passed, details = {}) { this.checks.push({ name, passed, ...details }); } };
}

/** Every customer-readable string of a check: message, suggestion, title, details (deep). */
function readable(check) {
  const parts = [];
  const visit = (v) => {
    if (typeof v === 'string') parts.push(v);
    else if (Array.isArray(v)) v.forEach(visit);
    else if (v && typeof v === 'object') Object.entries(v).forEach(([k, x]) => { if (k !== 'diagnostic') visit(x); });
  };
  visit(check);
  return parts.join('\n');
}

function assertTokenOnlyInDiagnostic(check, what) {
  assert.ok(check, `${what}: the failure check was recorded`);
  assert.ok(typeof check.message === 'string' && check.message.length > 0, `${what}: a message exists`);
  assert.doesNotMatch(readable(check), /ZZ_RAW_TOKEN_42|\/opt\/x/, `${what}: the raw text leaked into a customer-readable field`);
  assert.match(check.diagnostic || '', /ZZ_RAW_TOKEN_42/, `${what}: the raw text is in diagnostic`);
}

const throwing = async () => { throw new Error(TOKEN); };

describe('forced failure paths: the raw text lands in diagnostic, the outcome state is unchanged', () => {
  it('security: unreachable site headers check stays a failing error', async () => {
    const Mod = require('../src/modules/security');
    const mod = new Mod();
    mod._fetchHeaders = throwing;
    const result = recorder();
    await mod._checkSecurityHeaders({ get: () => 'https://example.test', getModuleConfig: () => ({}) }, result);
    const c = result.checks.find((x) => x.name === 'security:headers');
    assertTokenOnlyInDiagnostic(c, 'security');
    assert.strictEqual(c.passed, false);
    assert.strictEqual(c.severity, undefined); // addCheck defaults a failing check to error
  });

  it('wpVersionLeak: a homepage that cannot be fetched stays a passing info note', async () => {
    const Mod = require('../src/modules/wp-version-leak');
    const result = recorder();
    await new Mod().run(result, { wpVersionLeak: { url: 'https://example.test', fetchFn: throwing } });
    const c = result.checks.find((x) => x.name === 'wp-version-leak:homepage-fetch');
    assertTokenOnlyInDiagnostic(c, 'wpVersionLeak');
    assert.strictEqual(c.passed, true);
    assert.strictEqual(c.severity, 'info');
  });

  it('wpXmlrpcExposed: GET and POST probe failures stay passing info notes', async () => {
    const Mod = require('../src/modules/wp-xmlrpc-exposed');
    const result = recorder();
    await new Mod().run(result, { wpXmlrpcExposed: { url: 'https://example.test', fetchFn: throwing } });
    for (const name of ['wp-xmlrpc:get-error', 'wp-xmlrpc:post-error']) {
      const c = result.checks.find((x) => x.name === name);
      assertTokenOnlyInDiagnostic(c, name);
      assert.strictEqual(c.passed, true);
      assert.strictEqual(c.severity, 'info');
    }
  });

  it('wpAdminProtection: the login probe failure stays a passing info note', async () => {
    const Mod = require('../src/modules/wp-admin-protection');
    const result = recorder();
    await new Mod().run(result, { wpAdminProtection: { url: 'https://example.test', fetchFn: throwing } });
    const c = result.checks.find((x) => x.name === 'wp-admin-protection:login-probe-error');
    assertTokenOnlyInDiagnostic(c, 'wpAdminProtection');
    assert.strictEqual(c.passed, true);
  });

  it('memory: an ingest failure stays a passing info note', async () => {
    const Mod = require('../src/modules/memory');
    const { MemoryStore } = require('../src/core/memory');
    const original = MemoryStore.prototype.ingestLatestReport;
    MemoryStore.prototype.ingestLatestReport = () => { throw new Error(TOKEN); };
    const result = recorder();
    try {
      await new Mod().run(result, { projectRoot: makeTempDir('gt-diag-mem-') });
    } finally {
      MemoryStore.prototype.ingestLatestReport = original;
    }
    const c = result.checks.find((x) => x.name === 'memory:ingest-error');
    assertTokenOnlyInDiagnostic(c, 'memory');
    assert.strictEqual(c.passed, true);
    assert.strictEqual(c.severity, 'info');
  });

  it('aiReview: a provider failure stays a warning and names no vendor', async () => {
    const Mod = require('../src/modules/ai-review');
    const mod = new Mod();
    const dir = makeTempDir('gt-diag-ai-');
    const file = path.join(dir, 'a.js');
    fs.writeFileSync(file, 'module.exports = 1;\n');
    mod._getRecentChanges = () => [file];
    mod._callClaude = async () => { throw new Error(`Claude API error 529: overloaded_error ${TOKEN}`); };
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    const result = recorder();
    try {
      await mod.run(result, { projectRoot: dir, get: () => undefined, getModuleConfig: () => ({}) });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
    }
    const c = result.checks.find((x) => x.name === 'ai-review:error');
    assertTokenOnlyInDiagnostic(c, 'aiReview');
    assert.strictEqual(c.severity, 'warning');
    assert.doesNotMatch(readable(c), /claude|anthropic|overloaded/i);
  });

  it('agentic: a planning failure stays a warning and names no vendor', async () => {
    const Mod = require('../src/modules/agentic');
    const mod = new Mod();
    const dir = makeTempDir('gt-diag-agentic-');
    mod._listSourceFiles = () => [path.join(dir, 'a.js')];
    mod._planInvestigations = async () => { throw new Error(`API 401: invalid x-api-key ${TOKEN}`); };
    const saved = process.env.ANTHROPIC_API_KEY;
    process.env.ANTHROPIC_API_KEY = 'test-key-not-real';
    const result = recorder();
    try {
      await mod.run(result, { projectRoot: dir, _memory: {} });
    } finally {
      if (saved === undefined) delete process.env.ANTHROPIC_API_KEY; else process.env.ANTHROPIC_API_KEY = saved;
    }
    const c = result.checks.find((x) => x.name === 'agentic:plan-error');
    assertTokenOnlyInDiagnostic(c, 'agentic');
    assert.strictEqual(c.severity, 'warning');
    assert.doesNotMatch(readable(c), /anthropic|x-api-key|401/i);
  });

  it('typescriptStrictness: a tsconfig that is not JSON stays a warning that names the file', async () => {
    const Mod = require('../src/modules/typescript-strictness');
    const mod = new Mod();
    const dir = makeTempDir('gt-diag-ts-');
    fs.writeFileSync(path.join(dir, 'tsconfig.json'), '{ "compilerOptions": ZZ_RAW_TOKEN_42 }\n');
    const result = recorder();
    mod._scanTsconfig(path.join(dir, 'tsconfig.json'), dir, result);
    const c = result.checks.find((x) => x.name.startsWith('typescript-strictness:tsconfig-unparseable'));
    assert.ok(c, 'the unparseable check was recorded');
    assert.strictEqual(c.severity, 'warning');
    assert.match(c.message, /tsconfig\.json is not valid JSON, so strictness was not checked/);
    assert.doesNotMatch(readable(c), /Unexpected|position|ZZ_RAW_TOKEN_42/);
    assert.ok(c.diagnostic && c.diagnostic.length > 0 && c.diagnostic.length <= 500);
  });
});
