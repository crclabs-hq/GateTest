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
 * Limits of the walk (the forced-failure tests in part 2 are the backstop for these): it works line by
 * line with a 40-line window for aliases, so a helper defined in ANOTHER file that returns the text, or an
 * alias carried further than 40 lines, is not seen.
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
const { diagnosticText, failureDetails, splitDiagnostics, printableDiagnostic, DIAGNOSTIC_MAX } = require('../src/core/diagnostic');

const ROOT = path.join(__dirname, '..');

// ---------------------------------------------------------------------------------------------
// Part 1: the source walk
// ---------------------------------------------------------------------------------------------
const DEFAULT_IDS = '(?:[A-Za-z_]*(?:err|Err|error|Error|ex|exc)|e)';
const SINK = /(?<![.\w$])(?:message|details|suggestion|title|reason|fix|explanation)\s*:|_notChecked\(|addNotChecked\(|details\.push\(|addCheck\(|notes\.push\(/;
const ALIAS_WINDOW = 40;
const BT = String.fromCharCode(96);
const BINDING = /\bcatch\s*\(\s*([A-Za-z_$][\w$]*)\s*\)|\.catch\(\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>|\.on\(\s*['"]error['"]\s*,\s*\(?\s*([A-Za-z_$][\w$]*)\s*\)?\s*=>/g;

/** The regexp for "an expression carrying a caught error's text", for this file's error identifiers. */
function rawFor(src) {
  const bound = new Set();
  for (const m of src.matchAll(BINDING)) bound.add(m[1] || m[2] || m[3]);
  const named = [DEFAULT_IDS, ...[...bound].map((n) => n.replace(/[$]/g, '\\$&'))].join('|');
  const id = `(?:${named})`;
  const strict = `(?:${[DEFAULT_IDS.replace('|e)', ')'), ...[...bound]].join('|')})`;
  const re = new RegExp([
    `\\b${id}(?:\\?)?\\.(?:message|stack|cause)\\b`, // err.message, err?.message, err.stack, err.cause.message
    `\\b${strict}(?:\\?)?\\.toString\\(\\)`,
    `\\bString\\(\\s*${id}\\s*\\)`,
    `\\bJSON\\.stringify\\(\\s*${strict}\\b`,
    `\\$\\{\\s*${strict}\\s*\\}`,
    `['"${BT}]\\s*\\+\\s*${strict}\\b(?!\\s*[.(\\[])`, // 'x ' + err
    `\\b${strict}\\s*\\+\\s*['"${BT}]`, // err + ' x'
  ].join('|'));
  re.ids = named;
  return re;
}
// const { message } = err / const { message: m } = err: the text under a new name
const DESTRUCTURE = /\b(?:const|let|var)\s*\{([^}]*)\}\s*=\s*(.*)$/;
// const m = <raw>;  m = <raw>;
const ASSIGN = /(?<![.\w$])(?:(?:const|let|var)\s+)?([A-Za-z_$][\w$]*)\s*=(?!=|>)\s*(.*)$/;

/** Text of the balanced call starting at `open` (index of the "("), and the index after it. */
function balanced(str, open) {
  let depth = 0;
  let quote = null;
  for (let i = open; i < str.length; i += 1) {
    const c = str[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if ((c === ')' || c === ']' || c === '}') && --depth === 0) return { inner: str.slice(open + 1, i), end: i + 1 };
  }
  return { inner: str.slice(open + 1), end: str.length };
}

/** The text of the first top-level argument. */
function firstArg(inner) {
  let depth = 0;
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const c = inner[i];
    if (quote) {
      if (c === '\\') i += 1;
      else if (c === quote) quote = null;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') quote = c;
    else if (c === '(' || c === '[' || c === '{') depth += 1;
    else if (c === ')' || c === ']' || c === '}') depth -= 1;
    else if (c === ',' && depth === 0) return inner.slice(0, i);
  }
  return inner;
}

/**
 * The line with the SAFE slots removed, so only what a customer could read is left: a rethrown
 * `new Error(...)`, a console call, `diagnosticText(...)`/`splitDiagnostics(...)`, the value of a
 * `diagnostic:` property, and every `failureDetails(...)` argument but the first (the sentence).
 */
function scrub(line) {
  let out = line;
  const drop = (re, keepFirstArg) => {
    for (let m = re.exec(out); m; m = re.exec(out)) {
      const open = m.index + m[0].length - 1;
      const { inner, end } = balanced(out, open);
      out = out.slice(0, m.index) + (keepFirstArg ? firstArg(inner) : '') + out.slice(end);
      re.lastIndex = 0;
    }
  };
  drop(/\bnew Error\(/, false);
  drop(/\bconsole\.(?:error|warn|log)\(/, false);
  drop(/\bdiagnosticText\(/, false);
  drop(/\bsplitDiagnostics\(/, false);
  drop(/\bfailureDetails\(/, true);
  return out.replace(/(?<![.\w$])diagnostic\s*:\s*(?:[^,{}()]|\([^)]*\))*/g, '');
}

const FN_HEAD = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\(|\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:function\b|\([^)]*\)\s*=>|[A-Za-z_$][\w$]*\s*=>)/;

/** The lines of `src` where a caught error's text (directly, through an alias or through a helper's return) flows into a customer-readable slot. */
function leaks(src) {
  const RAW = rawFor(src);
  const lines = src.split(/\r?\n/);
  const out = [];
  const aliases = new Map(); // name -> last line index it may still be used on
  const helpers = new Set();
  let openTemplate = false; // inside a multi-line `message: \`...` template
  lines.forEach((line, i) => {
    if (/^\s*(?:\/\/|\*|\/\*)/.test(line)) return;
    const text = scrub(line);
    if (/^\s*return\b[^{]*$/.test(text) && RAW.test(text)) {
      for (let k = i; k >= Math.max(0, i - 15); k -= 1) {
        const h = FN_HEAD.exec(lines[k]);
        if (h) { helpers.add(h[1] || h[2]); break; }
      }
    }
    const ticks = (line.match(/(?<!\\)`/g) || []).length;
    const wasOpen = openTemplate;
    if (SINK.test(text) && ticks % 2 === 1 && !wasOpen) openTemplate = true;
    else if (wasOpen && ticks % 2 === 1) openTemplate = false;
    const sinkLine = SINK.test(text) || /\bfailureDetails\(/.test(line) || wasOpen;
    let hit = false;
    if (sinkLine) {
      hit = RAW.test(text);
      const use = text.replace(/^.*?=\s*/, (m) => (ASSIGN.test(line) && !SINK.test(text) ? '' : m));
      for (const [name, last] of aliases) if (i <= last && new RegExp(`(?<![.\\w$])${name}(?![\\w$])`).test(use)) hit = true;
      for (const name of helpers) if (new RegExp(`(?<![.\\w$])${name}\\(`).test(text)) hit = true;
    }
    if (hit) out.push({ line: i + 1, text: line.trim() });
    // register aliases AFTER judging this line, so a definition is not its own use
    const destructure = DESTRUCTURE.exec(text);
    if (destructure && new RegExp(`^\\s*(?:${RAW.ids})\\b`).test(destructure[2])) {
      for (const part of destructure[1].split(',')) {
        const [key, alias] = part.split(':').map((x) => x.trim());
        if (/^(?:message|stack|cause)$/.test(key)) aliases.set(alias || key, i + ALIAS_WINDOW);
      }
    }
    const assign = ASSIGN.exec(text);
    if (assign && RAW.test(assign[2])) aliases.set(assign[1], i + ALIAS_WINDOW);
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
  ['src/modules/live-crawler-report.js', 'message: e.message || null', 'e is a crawl-error record whose message is already an authored sentence (its raw text is e.diagnostic)'],
  ['src/modules/error-swallow.js', 'err.code === SCOPE_BUDGET_CODE', 'only compensation-scope.js\'s own ScopeBudgetError (code GT_SCOPE_BUDGET) carries an authored budget sentence; any other throw, RangeError included, is the diagnostic'],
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
    ['optional chaining', "details.push({ message: `Failed: ${err?.message}` });"],
    ['err.toString()', "message: 'Failed: ' + err.toString(),"],
    ['JSON.stringify(err)', "suggestion: JSON.stringify(err),"],
    ['string concatenation', "message: 'Failed: ' + err,"],
    ['err.cause.message', "message: `Failed: ${err.cause.message}`,"],
    ['a destructured message', ['const { message } = err;', "result.addCheck('x', false, { message: `Failed: ${message}` });"].join('\n'), 1],
    ['a renamed destructured message', ['const { message: why } = err;', "result.addCheck('x', false, { message: why });"].join('\n'), 1],
    ['a declared-then-assigned alias', ['let m;', 'm = err.message;', "result.addCheck('x', false, { message: m });"].join('\n'), 1],
    ['another catch binding name', ['try { go(); } catch (reason) {', "  result.addCheck('x', false, { message: `Failed: ${reason.message}` });", '}'].join('\n'), 1],
    ['a multi-line message template', ["result.addCheck('x', false, {", '  message: `Failed to read', '    the file: ${err.message}`,', '});'].join('\n'), 1],
    ['an alias of the message', ['const m = err.message;', "result.addCheck('x', false, { message: `Failed: ${m}` });"].join('\n'), 1],
    ['an alias of String(err)', ['const text = String(err);', 'details.push(text);'].join('\n'), 1],
    ['a helper returning the text', ['function reasonOf(err) {', '  return err && err.message ? err.message : String(err);', '}', "this._notChecked(result, `Browser failed: ${reasonOf(err)}`);"].join('\n'), 1],
    ['the raw text in the sentence argument of the helper', "...failureDetails(`Failed: ${err.message}`, err),"],
    ['a message and a diagnostic on one line', "{ message: `Failed: ${err.message}`, diagnostic: diagnosticText(err) }"],
  ];
  for (const [name, snippet, want = 1] of POSITIVE) {
    it(`POSITIVE: flags ${name}`, () => assert.strictEqual(leaks(snippet).length, want, snippet));
  }
  const QUIET = [
    ['the helper', "...failureDetails('Could not fetch the homepage.', err),"],
    ['the diagnostic slot', 'diagnostic: diagnosticText(err),'],
    ['a rethrown Error', 'reject(new Error(`Parse error: ${err.message}`));'],
    ['a comment', '// message: err.message would leak'],
    ['an authored message', "message: 'Could not fetch the homepage.',"],
    ['the diagnostic property on a message line', "{ message: 'Could not fetch.', diagnostic: err.message }"],
    ['an alias used only as a diagnostic', ['const m = err.message;', 'result.addCheck(\'x\', false, { message: \'Could not fetch.\', diagnostic: m });'].join('\n')],
    ['plain concatenation of a non-error', "message: 'Failed: ' + name,"],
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

describe('the console reporter prints the diagnostic as one safe line', () => {
  const ESC = String.fromCharCode(27);
  const BEL = String.fromCharCode(7);
  const HOSTILE = `boom ${ESC}[31mred${ESC}[0m ${ESC}]0;evil title${BEL}${ESC}]8;;http://evil${ESC}\\link\u009b31m\u0001 end\nsecond line`;

  it('printableDiagnostic strips ANSI, OSC and control characters and keeps the first line', () => {
    const out = printableDiagnostic(HOSTILE);
    assert.strictEqual(out, 'boom red link end');
    assert.doesNotMatch(out, /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    assert.strictEqual(printableDiagnostic('a\tb'), 'a\tb'); // tab survives
  });

  it('the reporter prints reason: with the stripped text and never the raw bytes', () => {
    const { EventEmitter } = require('events');
    const { ConsoleReporter } = require('../src/reporters/console-reporter');
    const runner = new EventEmitter();
    new ConsoleReporter(runner);
    const check = { name: 'x:y', passed: false, severity: 'error', message: 'authored', diagnostic: HOSTILE };
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      runner.emit('module:end', { module: 'x', status: 'failed', duration: 1, checks: [check], errorChecks: [check], warningChecks: [], fixes: [] });
    } finally { console.log = original; }
    const out = lines.join('\n');
    const printed = out.split('\n').find((l) => l.includes('reason:'));
    assert.ok(printed, 'a reason: line was printed');
    assert.ok(printed.includes('boom red link end'));
    assert.doesNotMatch(printed.replace(/\u001b\[[0-9;]*m/g, ''), /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    assert.ok(!out.includes('evil title'));
  });

  it('prints no reason: line when the diagnostic is nothing but control characters', () => {
    const { EventEmitter } = require('events');
    const { ConsoleReporter } = require('../src/reporters/console-reporter');
    const runner = new EventEmitter();
    new ConsoleReporter(runner);
    const check = { name: 'x:y', passed: false, severity: 'error', message: 'authored', diagnostic: `${ESC}[31m${ESC}[0m\u0001${BEL}` };
    const lines = [];
    const original = console.log;
    console.log = (...args) => lines.push(args.join(' '));
    try {
      runner.emit('module:end', { module: 'x', status: 'failed', duration: 1, checks: [check], errorChecks: [check], warningChecks: [], fixes: [] });
    } finally { console.log = original; }
    assert.ok(!lines.join('\n').includes('reason:'));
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
    // The baseline (an address that cannot exist) answers 404; only the real login and admin probes throw.
    const fetchFn = async (u) => (/wp-login|wp-admin/.test(u) ? throwing() : { status: 404, headers: {}, body: '' });
    await new Mod().run(result, { wpAdminProtection: { url: 'https://example.test', fetchFn } });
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

// Table-driven: every WP probe module and the whole browser-launch family, one stub each.
const WP_MODULES = [
  ['wp-exposed-files', 'wpExposedFiles'],
  ['wp-user-enumerate', 'wpUserEnumerate'],
  ['wp-plugin-cve-check', 'wpPluginCveCheck'],
  ['wp-theme-abandonment', 'wpThemeAbandonment'],
  ['wp-malware-patterns', 'wpMalwarePatterns'],
  ['wp-php-version-eol', 'wpPhpVersionEol'],
  ['wp-backup-validation', 'wpBackupValidation'],
  ['wp-version-leak', 'wpVersionLeak'],
  ['wp-xmlrpc-exposed', 'wpXmlrpcExposed'],
  ['wp-admin-protection', 'wpAdminProtection'],
];

describe('forced failure paths, table-driven: WP probe modules', () => {
  for (const [file, key] of WP_MODULES) {
    it(`${file}: a thrown probe puts the raw text in diagnostic only, and nothing turns into a failure`, async () => {
      const Mod = require(`../src/modules/${file}`);
      const result = recorder();
      await new Mod().run(result, { [key]: { url: 'https://example.test', fetchFn: throwing, probeFn: throwing, timeoutMs: 1000 } });
      const withDiagnostic = result.checks.filter((c) => c.diagnostic);
      assert.ok(withDiagnostic.length > 0, `${file}: no check carried the raw reason`);
      for (const c of result.checks) {
        assert.doesNotMatch(readable(c), /ZZ_RAW_TOKEN_42|\/opt\/x/, `${file}: ${c.name} leaked the raw text`);
      }
      for (const c of withDiagnostic) {
        assert.match(c.diagnostic, /ZZ_RAW_TOKEN_42/);
        assert.ok(c.message && c.message.length > 0);
        assert.strictEqual(c.passed, true, `${file}: ${c.name} stays a passing note, as on main`);
        assert.strictEqual(c.severity, 'info', `${file}: ${c.name} stays an info note, as on main`);
        assert.ok(c.notChecked === undefined || c.notChecked === true, `${file}: ${c.name} not-checked flag`);
      }
    });
  }
});

describe('forced failure paths, table-driven: the browser-launch family', () => {
  const FAMILY = ['console-errors', 'form-testing', 'visual-regression', 'runtime-errors', 'interactive-elements', 'design-system-compliance', 'mobile-rendering', 'performance-budget'];
  it('every module says NOT CHECKED with an authored sentence and keeps the launch error in diagnostic', async () => {
    const Module = require('node:module');
    const launcher = require('../src/core/browser-launcher');
    const originalLaunch = launcher.launchBrowser;
    const originalLoad = Module._load;
    launcher.launchBrowser = throwing;
    Module._load = function load(request, ...rest) {
      if (request === 'playwright' || request === 'playwright-core') return { chromium: {}, firefox: {}, webkit: {} };
      return originalLoad.call(this, request, ...rest);
    };
    try {
      for (const file of FAMILY) {
        const resolved = require.resolve(`../src/modules/${file}`);
        delete require.cache[resolved];
        const Mod = require(resolved);
        const result = recorder();
        const config = { getModuleConfig: () => ({ url: 'https://example.test' }), get: () => 'https://example.test', projectRoot: makeTempDir('gt-diag-launch-') };
        await new Mod().run(result, config);
        const c = result.checks.find((x) => /:not-checked$/.test(x.name) && x.diagnostic);
        assert.ok(c, `${file}: no not-checked check carried the launch error (${JSON.stringify(result.checks.map((x) => x.name))})`);
        assert.strictEqual(c.passed, false, file);
        assert.strictEqual(c.severity, 'info', file);
        assert.strictEqual(c.notChecked, true, file);
        assertTokenOnlyInDiagnostic(c, file);
        assert.match(c.message, /^Browser launch failed/);
      }
    } finally {
      launcher.launchBrowser = originalLaunch;
      Module._load = originalLoad;
    }
  });
});

describe('error-swallow: only compensation-scope\'s own budget errors keep their text', () => {
  const scope = require('../src/core/compensation-scope');
  const swallowPath = require.resolve('../src/modules/error-swallow');
  const run = (thrower) => {
    const original = scope.compensationScopeFindings;
    scope.compensationScopeFindings = thrower;
    delete require.cache[swallowPath];
    try {
      const Mod = require(swallowPath);
      const mod = new Mod();
      const result = recorder();
      mod._result = result;
      mod._compensationScope(['try {', '} catch (e) {', '}'], ['try {', '} catch (e) {', '}'], 'a.ts');
      return result.checks.find((c) => /compensation-unchecked/.test(c.name));
    } finally {
      scope.compensationScopeFindings = original;
      delete require.cache[swallowPath];
    }
  };
  const SENTENCE = 'NOT CHECKED for compensation scope.';
  const natives = [
    ['a native stack overflow', () => { const f = () => f(); f(); }],
    ["'x'.repeat(2 ** 30)", () => 'x'.repeat(2 ** 30)],
    ['new Array(-1)', () => new Array(-1)],
    ['a plain Error', () => { throw new Error(TOKEN); }],
  ];
  for (const [name, fn] of natives) {
    it(`${name}: the authored sentence, the raw text only in diagnostic, state unchanged`, () => {
      const c = run(() => { fn(); });
      assert.ok(c, 'the not-checked finding was recorded');
      assert.strictEqual(c.message, SENTENCE);
      assert.ok(c.diagnostic && c.diagnostic.length > 0);
      assert.strictEqual(c.severity, 'info');
    });
  }
  it('both of the module\'s own caps still read as their budget sentence', () => {
    const real = (masked) => {
      const Mod = require(swallowPath);
      const mod = new Mod();
      const result = recorder();
      mod._result = result;
      mod._compensationScope(masked, masked, 'a.ts');
      delete require.cache[swallowPath];
      return result.checks.find((c) => /compensation-unchecked/.test(c.name));
    };
    const lines = new Array(scope.MAX_LINES + 1).fill('} catch (e) {');
    const c = real(lines);
    assert.match(c.message, /NOT CHECKED for compensation scope: .*compensation cap/);
    assert.strictEqual(c.severity, 'info');
    const err = new scope.ScopeBudgetError('compensation analysis stopped after 1 steps (work budget)');
    const stepCap = run(() => { throw err; });
    assert.match(stepCap.message, /NOT CHECKED for compensation scope: .*work budget/);
    assert.strictEqual(stepCap.severity, 'info');
    assert.ok(err instanceof RangeError && err.code === scope.SCOPE_BUDGET_CODE);
  });
});
