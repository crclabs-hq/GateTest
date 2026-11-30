'use strict';

// The one serializer every customer-facing scan/module payload passes through (website/app/lib/customer-scan-payload.js),
// and the boundary tests: a module's crash/skip text, a tokenless auth failure, a DB-unavailable usage call and a
// refused host leave as authored sentences only. Secret-shaped inputs are assembled at run time.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const { customerModule, customerModules } = require('../website/app/lib/customer-scan-payload');
const { redactScanResult } = require('../lib/scan-redaction');
const { redactForLog, describeConnectionError, publicError } = require('../website/app/lib/api-error');
const copy = require('../website/app/lib/not-checked-copy');

const J = (...p) => p.join('');
const SCANDIR = "ENOENT: no such file or directory, scandir '/var/lib/gatetest/scan-work/abc'";
const RAW = /ENOENT|\/var\/lib|\/tmp\/|scandir|ECONNREFUSED|GITHUB_TOKEN|MERJAX_API_TOKEN|GLUECRON_API_TOKEN|DATABASE_URL|playwright|npx |npm install|\.cache/i;

function quiet(fn) {
  const orig = console.error; const lines = [];
  console.error = (...a) => { lines.push(a.join(' ')); };
  try { return { value: fn(), lines }; } finally { console.error = orig; }
}

test('a crashed module: crashed, skipped and details leave as authored sentences; unknown keys are dropped', () => {
  const { value, lines } = quiet(() => customerModule({
    name: 'syntax', status: 'skipped', checks: 0, issues: 0, duration: 4,
    crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}`,
    details: ['[error] Unexpected token (src/a.js:3)', 'Module error: boom at /opt/x.js:9', SCANDIR],
    error: 'ECONNREFUSED 127.0.0.1:5432', reason: 'x', hint: 'y', message: 'z', costUsd: 1.5, tokensIn: 9, secretKey: 'k',
    findings: [{ rule: 'r', severity: 'error', message: 'A finding', file: 'src/a.js', line: 3, fix: 'internal', cost: 1 }],
  }));
  assert.doesNotMatch(JSON.stringify(value), RAW);
  assert.deepEqual(Object.keys(value).sort(), ['checks', 'crashed', 'details', 'duration', 'findings', 'issues', 'name', 'skipped', 'status']);
  assert.equal(value.details[0], '[error] Unexpected token (src/a.js:3)', 'a finding line passes');
  assert.equal(value.details[1], 'could not complete on this scan');
  assert.deepEqual(Object.keys(value.findings[0]).sort(), ['file', 'line', 'message', 'rule', 'severity']);
  assert.ok(lines.some((l) => /scandir/.test(l)), 'the raw text went to the operator log');
});
test('a skipped module keeps an authored skip sentence and maps a browser-install instruction', () => {
  const { value } = quiet(() => [
    customerModule({ name: 'bundleSize', status: 'skipped', skipped: 'no package.json at repo root' }),
    customerModule({ name: 'explorer', status: 'skipped', skipReason: 'browser', skipped: 'Skipped autonomous exploration — this scanner has no browser installed. To enable it locally: npm install playwright && npx playwright install chromium' }),
  ]);
  assert.equal(value[0].skipped, 'no package.json at repo root');
  assert.equal(value[1].skipped, 'browser checks did not run on this scan');
  assert.equal(value[1].skipReason, 'browser');
  assert.equal('skipReason' in quiet(() => customerModule({ name: 'x', skipReason: 'not-checked:acme-secret-customer' })).value, false, 'control: a code that is not a kind does not leave');
  assert.doesNotMatch(JSON.stringify(value), RAW);
});
test('redactScanResult is the boundary: paid and unpaid modules both come out serialized', () => {
  const result = { totalIssues: 1, modules: [
    { name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}`, secret: 'x' },
    { name: 'secrets', status: 'failed', checks: 1, issues: 1, crashed: SCANDIR, details: ['[error] a (b.js:1)'] },
  ] };
  const { value } = quiet(() => redactScanResult({ result, paidTier: 'quick', tierModules: ['syntax'] }));
  assert.doesNotMatch(JSON.stringify(value.modules), RAW);
  assert.equal(value.modules[0].secret, undefined);
  assert.equal(value.modules[1].redacted, true);
  assert.deepEqual(value.modules[1].details, []);
});
test('a stored row (written before the serializer) is covered on read', () => {
  const { value } = quiet(() => customerModules([{ name: 'syntax', status: 'skipped', checks: 0, issues: 0, crashed: SCANDIR, skipped: `did not complete: ${SCANDIR}` }, null, 'x']));
  assert.doesNotMatch(JSON.stringify(value), RAW);
  assert.equal(value.length, 3);
});
test('every route that returns `modules` serializes them (the named emitters)', () => {
  const web = path.join(__dirname, '../website/app');
  for (const [file, pat] of [
    ['api/scan/status/route.ts', /modules: customerModules\(modules\)/],
    ['api/v1/scan/route.ts', /modules: customerModules\(result\.modules\)/],
    ['api/playground/scan/route.ts', /modules:\s+customerModules\(result\.modules\)/],
    ['api/playground/scan/stream/route.ts', /modules: customerModules\(modules\)/],
  ]) assert.match(fs.readFileSync(path.join(web, file), 'utf8'), pat, file);
  assert.match(fs.readFileSync(path.join(__dirname, '../lib/scan-redaction.js'), 'utf8'), /customerModule\(mod\)/);
});

test('the scan/run access failure and the usage ledger answer authored sentences; the refused host is a class', () => {
  const run = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/run/route.ts'), 'utf8');
  assert.match(run, /We could not read \$\{owner\}\/\$\{repo\}\. If it is private, install the app or check access\./);
  assert.doesNotMatch(run, /Cannot access \$\{owner\}\/\$\{repo\}\$\{auth\.error/);
  const ledger = require('../website/app/lib/usage-ledger');
  assert.equal(typeof ledger, 'object');
  const src = fs.readFileSync(path.join(__dirname, '../website/app/lib/usage-ledger.js'), 'utf8');
  assert.doesNotMatch(src, /error: err && err\.message \? err\.message/);
  assert.match(src, /publicError\(err, 'database_unavailable', 'usage ledger'\)/);
  for (const [code, want] of [['ECONNREFUSED', 'the host refused the connection'], ['ENOTFOUND', 'the name did not resolve'], ['ETIMEDOUT', 'timed out'], ['CERT_HAS_EXPIRED', 'TLS handshake failed'], ['EWHATEVER', 'the connection failed']]) {
    assert.equal(describeConnectionError({ code, message: `connect ${code} 10.0.0.5:443` }), want, code);
  }
  const route = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/server/route.ts'), 'utf8');
  assert.doesNotMatch(route, /details\.push\(`error: \$\{e\.message\}`\)/);
  assert.match(route, /describeConnectionError\(e\)/);
});
test('the network emitters map the engine reason: scan-stream-events and the not-checked lists', () => {
  const { buildModuleEndEvent } = require('../website/app/lib/scan-stream-events');
  const ev = buildModuleEndEvent({ module: 'crossBrowser', checks: [{ name: 'x', passed: false, notChecked: true, reasonKind: 'browser', message: 'No browser engine could be launched. Run: npx playwright install chromium; npm install playwright' }] });
  assert.doesNotMatch(JSON.stringify(ev), RAW);
  assert.equal(ev.reason, 'browser checks did not run on this scan');
  assert.equal(buildModuleEndEvent({ module: 'crossBrowser', checks: [{ name: 'x', passed: false, notChecked: true, message: 'No browser engine could be launched' }] }).reason, 'not checked on this scan', 'control: no kind, no guess');
  const list = copy.customerNotCheckedList([{ module: 'explorer', kind: 'browser', reason: 'npm install playwright && npx playwright install chromium' }]);
  assert.doesNotMatch(JSON.stringify(list), RAW);
  assert.deepEqual(list, [{ module: 'explorer', reason: 'browser checks did not run on this scan' }]);
  assert.equal(copy.customerModuleChecks([{ module: 'm', status: 'not-checked', kind: 'browser', reason: 'npx playwright install' }])[0].reason, 'browser checks did not run on this scan');
});

test('redactForLog masks the forms the reviewer listed (assembled at run time)', () => {
  const cases = [
    [J('sk', '-ant-', 'api03-abcdefghijklmnop'), 'api03-abcdefghijklmnop'],
    [J('whsec', '_', 'abcdefgh12345678'), 'abcdefgh12345678'],
    ['Cookie: session=abc123; other=zzz', 'abc123'],
    ['Set-Cookie: sid=abcdef; HttpOnly', 'abcdef'],
    [J('-----BEGIN RSA PRIVATE', ' KEY-----\nMIIabcdef\n-----END RSA PRIVATE', ' KEY-----'), 'MIIabcdef'],
    ['Authorization: Basic dXNlcjpwYXNz', 'dXNlcjpwYXNz'],
    ['secret_key_base=abcdef0123456789', 'abcdef0123456789'],
    ['Bearer ab12', 'ab12'],
    ['Bearer abcdefghijklmnop', 'abcdefghijklmnop'],
  ];
  for (const [input, secret] of cases) assert.ok(!redactForLog(input).includes(secret), `${input.slice(0, 20)} leaked`);
  assert.match(redactForLog('connect to db.internal failed'), /db\.internal/, 'a non-secret passes');
  const { lines } = quiet(() => publicError(new Error(J('failed ', 'Authorization: Bearer ', 'abcdefghijklmnop')), 'scan_failed', 't'));
  assert.doesNotMatch(lines.join(' '), /abcdefghijklmnop/);
});

test('mapper slots: a summary tail passes only as the authored numeric cut forms; the standalone sentence has a subject', () => {
  assert.equal(copy.customerScanSummary('12 modules, 0 issues — Not checked: ECONNREFUSED 127.0.0.1:5432'), '12 modules, 0 issues');
  assert.equal(copy.customerScanSummary('4 modules, 1 issue — ◐ Partial: DATABASE_URL=postgres://u:p@h/db is unset'), '4 modules, 1 issue');
  const cut = '◐ Partial: 2 of 20 modules ran and none blocked; 18 never started before the 60s budget ran out — this is not a pass.';
  assert.equal(copy.customerScanSummary(`20 modules, 3 issues — ${cut}`), `20 modules, 3 issues — ${cut}`);
  assert.equal(copy.customerScanSummary('boom /var/x'), 'This scan could not complete.');
  assert.equal(copy.customerFailure('connect ECONNREFUSED 10.0.0.5'), 'This scan could not complete.');
  assert.match(copy.FAILED_SENTENCE, /^[A-Z].*\.$/);
});
test('fix errors: a path that looks like an @mention or climbs is refused or code-spanned in Markdown', () => {
  assert.equal(copy.customerFixError('Skipped @everyone/x.js: file too large', { markdown: true }), 'Skipped `@everyone/x.js`: file too large');
  assert.equal(copy.customerFixError('Skipped a/../b.js: file too large'), 'could not complete on this scan');
  assert.equal(copy.customerFixError('Skipped src/a.js: file too large'), 'Skipped src/a.js: file too large');
  const { composePrBody } = require('../website/app/lib/pr-composer');
  const body = composePrBody({ fixes: [], errors: ['Skipped @everyone/x.js: file too large'], repoUrl: 'https://github.com/o/r', tier: 'scan_fix' });
  assert.match(body, /`@everyone\/x\.js`/);
});

// ── forty hostile inputs through every mapper: nothing raw comes out ──────────────────────────────────────────────
const HOSTILE = [
  '/var/lib/gatetest/unit-env/platform.env', 'ECONNREFUSED 127.0.0.1:5432', 'password authentication failed for user "gatetest"',
  'Error: boom\n    at foo (/opt/gatetest/website/x.js:1:2)', 'DATABASE_URL=postgres://gatetest:hunter2@127.0.0.1/db',
  J('sk_live_', 'abcdefghijklmnop1234'), 'x'.repeat(60), 'cannot access /etc/passwd', '@everyone look <script>alert(1)</script>',
  'No GitHub token configured (GITHUB_TOKEN)', 'MERJAX_API_TOKEN is not set', 'GLUECRON_API_TOKEN missing', 'getaddrinfo ENOTFOUND db.internal',
  'connect ECONNREFUSED 169.254.169.254:80', 'relation "users" does not exist', 'SELECT * FROM users WHERE id = 1', 'read ENOENT ~/.config/foo',
  'could not open C:/Users/bob/x', 'failed at line 42 in src/modules/foo.js', 'localhost:3000 refused', J('Bearer ', 'abcdefghijklmnop'),
  J('Authorization: Basic ', 'dXNlcjpwYXNz'), 'Cookie: session=abc123', J('-----BEGIN PRIVATE', ' KEY-----\nMIIabc\n-----END PRIVATE', ' KEY-----'),
  'secret_key_base=abcdef0123456789', 'npm install playwright && npx playwright install chromium', '╔═══╗ Looks like Playwright was just installed ║ <3 Playwright Team',
  "scandir '/var/lib/gatetest/scan-work/abc'", 'TypeError: Cannot read properties of undefined (reading \'x\')', 'at Object.<anonymous> (/srv/app/index.js:3:9)',
  'https://user:pass@host.example/path returned 500', '../../etc/shadow', 'a/../../b', '~/secrets', 'C:\\Windows\\system32', 'node_modules/.cache/x',
  J('ghp_', 'abcdefghijklmnopqrstuvwxyz0123456789'), J('whsec_', 'abcdefgh12345678'), J('sk-ant-', 'api03-abcdefghijklmnop'), '<img src=x onerror=alert(1)>', '\u0000\u001b[31mred',
];
const LEAK = /\/var\/|\/opt\/|\/etc\/|\/srv\/|~\/|[A-Z]:[\\/]|node_modules|\.\.\/|ECONN|ENOENT|ENOTFOUND|\b\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}\b|GITHUB_TOKEN|MERJAX_API|GLUECRON_API|DATABASE_URL|hunter2|abc123|dXNlcjpwYXNz|MIIabc|abcdef0123456789|playwright|npx |npm install|sk_live|ghp_|whsec_|sk-ant|<script|onerror|\u001b|password authentication|relation "|SELECT |getaddrinfo|at Object|TypeError|localhost|user:pass|@everyone/i;

// Detail lines and finding messages are NOT in this sweep: they are product content about the customer's code and pass by
// provenance (see the detail-line tests below), so an env-var name, an address or a path in one is the customer's own.
test('forty hostile inputs through every mapper: nothing raw comes out', () => {
  assert.ok(HOSTILE.length >= 40);
  const mappers = {
    customerReason: (x) => copy.customerReason(x), customerReasonFailed: (x) => copy.customerReason(x, 'm', 'failed'),
    customerScanSummary: (x) => copy.customerScanSummary(x), customerFailure: (x) => copy.customerFailure(x),
    customerFixError: (x) => copy.customerFixError(`Skipped src/a.js: ${x}`, { markdown: true }),
    customerFixErrorWhole: (x) => copy.customerFixError(x), customerRootCause: (x) => copy.customerRootCause({ why: x, class: 'k' }).why,
    customerScanError: (x) => copy.customerScanError(x), customerCoverageReason: (x) => copy.customerCoverageReason(x),
    customerApiError: (x) => require('../website/app/lib/api-error').customerApiError({ error: x }, 'fallback sentence'),
    moduleSkipped: (x) => customerModule({ name: 'm', skipped: x }).skipped, moduleCrashed: (x) => customerModule({ name: 'm', crashed: x }).crashed,
    moduleNotChecked: (x) => customerModule({ name: 'm', notChecked: x }).notChecked,
    notCheckedList: (x) => copy.customerNotCheckedList([{ module: 'm', reason: x }])[0].reason,
  };
  const { value: bad } = quiet(() => {
    const out = [];
    for (const [name, fn] of Object.entries(mappers)) for (const h of HOSTILE) {
      const got = String(fn(h));
      if (LEAK.test(got)) out.push(`${name}(${JSON.stringify(h).slice(0, 40)}) => ${got.slice(0, 80)}`);
    }
    return out;
  });
  assert.deepEqual(bad, []);
});

// ── sixth review: detail-line leak test, work-dir relativising, authored hints, throwing getters, wp, status fallback, MCP ──
const WORK = '/var/lib/gatetest/scan-work/abc123';
const ROOT = '/tmp/gatetest-scan-Ab12Cd';
const BOX_DETAILS = [
  `[error] ENOENT: no such file or directory, open '/var/lib/gatetest/unit-env/platform.env'`, 'src/a.js: see /opt/gatetest/website/app/x.ts',
  'Module error: connect ECONNREFUSED 127.0.0.1:5432', 'Module failed: x', '', '   ',
];
const REAL_SENTENCES = [
  '[error] Hardcoded API key in source (src/config.js:12)', '[warning] Missing CSP header', 'src/a.js:3: console.log left in code', 'package.json: invalid JSON — cannot inspect dependencies',
  '[error] process.env.DATABASE_URL is read but not documented (src/db.js:4)', '[warning] Hardcoded localhost URL http://localhost:3000/api (src/client.js:8)',
  '[error] SQL injection: user input concatenated into a query at src/inject.js:3', '[error] GITHUB_TOKEN is exposed to pull_request workflows (.github/workflows/ci.yml:9)',
  '[warning] Dockerfile writes to /var/lib/apt without cleanup (Dockerfile:5)', '[error] connect ECONNREFUSED 127.0.0.1:5432 is hard-coded in src/pool.js:2', '[error] TypeError: x is not a function is thrown in src/a.js:7 unguarded',
  '[warning] Default route binds 0.0.0.0:8080 (src/server.js:11)', '[error] CVE-2021-3749: axios <0.21.2 is vulnerable to ReDoS (package.json:14)',
  '[warning] Absolute path /usr/local/bin/node assumed in scripts/run.sh:2', '[info] Deploy readiness: 🚀 missing health endpoint',
  // Customer content that merely looks like internals: a stack trace in a fixture, node:internal, near-miss box names, a customer dir named like our workspace.
  '[error] fixture throws:\n    at run (/srv/app/x.js:9:3)\n    at main (/srv/app/y.js:1:1)', '[warning] imports node:internal/errors, which is not public API (src/e.js:2)',
  'src/a.js: copies /opt/gatetest-clone/x into the image', 'src/b.js: mounts /var/lib/gatetest-data/db', '[error] unsafe path gatetest-scan-Ab12Cd/src/x.js (gatetest-scan-Ab12Cd/src/x.js:3)',
  '[warning] clone failed for https://x-access-token:abc123@git.example/o/r.git in scripts/clone.sh:4',
];
test('a detail line passes unchanged unless it names one of OUR two box prefixes (segment-exact); the real root comes off', () => {
  const { value } = quiet(() => BOX_DETAILS.map((d) => copy.customerDetail(d)));
  for (const [i, v] of value.entries()) assert.equal(v, 'could not complete on this scan', JSON.stringify(BOX_DETAILS[i]));
  for (const ok of REAL_SENTENCES) assert.equal(copy.customerDetail(ok), ok, ok);
  assert.equal(copy.customerDetail(`[error] Hardcoded key in ${ROOT}/src/b.js:3`, ROOT), '[error] Hardcoded key in src/b.js:3', 'exactly the workspace root comes off');
  assert.equal(copy.customerDetail('src/scan-work/x/y.js: bad', ROOT), 'src/scan-work/x/y.js: bad', 'a customer directory named scan-work is not touched');
  assert.equal(copy.customerDetail(`${ROOT}/src/a.js: bad`, ROOT), 'src/a.js: bad', 'the first repo directory is kept');
  assert.equal(copy.customerDetail(`/private${ROOT}/src/a.js: bad`, ROOT), 'src/a.js: bad', 'the /private realpath twin');
  assert.equal(copy.customerDetail(`${ROOT}/gatetest-scan-Ab12Cd/x.js: bad`, ROOT), 'gatetest-scan-Ab12Cd/x.js: bad', 'a customer top directory named like the workspace is kept');
  assert.equal(copy.customerDetail(`src/a.js: bad in ${ROOT}`, ROOT), 'src/a.js: bad in .', 'a bare root with no slash names the repository root');
  assert.equal(copy.customerDetail(`${ROOT}/src/a.js: bad`), `${ROOT}/src/a.js: bad`, 'no root passed: a finding is left as written');
  assert.equal(copy.relativiseWorkPaths('/tmp/gatetest-scan-Ab12Cd/src/a.js'), 'src/a.js', 'the name pattern applies only to non-finding text and only without a root');
});
test('a finding passes unchanged except the root; box-prefix findings are withheld; rule needs an id shape; a `diagnostic` key is dropped', () => {
  const { value } = quiet(() => customerModule({
    name: 'security', status: 'failed', checks: 1, issues: 5, upgradeHint: 'Set GITHUB_TOKEN and retry', diagnostic: 'raw ECONNREFUSED 10.0.0.5',
    findings: [
      { rule: 'r', severity: 'error', message: `Reads ${ROOT}/src/c.js unsafely; GITHUB_TOKEN at 127.0.0.1`, file: `${ROOT}/src/c.js`, line: 4, diagnostic: 'raw boom' },
      { rule: 'r', severity: 'error', message: 'wrote /opt/gatetest/a.js', file: 'a.js', line: 1 },
      { rule: 'r', severity: 'error', message: 'stack in a customer fixture:\n    at x (/srv/y.js:1:2)', file: 'a.js', line: 1 },
      { rule: 'x<script>alert(1)</script>', severity: 'error', message: 'ok', file: 'a.js', line: 1 },
      { rule: 'env-vars:missing-from-example:NO_PROXY', severity: 'warning', message: 'ok', file: 'a.js' },
    ],
  }), ROOT);
  const quietRoot = customerModules([{ name: 'security', findings: [{ message: `x ${ROOT}/src/c.js`, file: `${ROOT}/src/c.js` }] }], { workspaceRoot: ROOT })[0].findings[0];
  assert.equal(quietRoot.file, 'src/c.js'); assert.equal(quietRoot.message, 'x src/c.js');
  assert.equal(value.findings[0].file, null, 'with no root passed an absolute file is not a repo-relative path');
  assert.match(value.findings[0].message, /gatetest-scan-Ab12Cd\/src\/c\.js/, 'and the message is left as written');
  assert.equal(value.findings[1].message, "This finding's text could not be shown.");
  assert.equal(value.findings[2].message, 'stack in a customer fixture:\n    at x (/srv/y.js:1:2)', 'a customer stack trace passes verbatim');
  assert.equal(value.findings[3].rule, undefined, 'a rule without an id shape is dropped');
  assert.equal(value.findings[4].rule, 'env-vars:missing-from-example:NO_PROXY');
  for (const id of ['secrets:gitignore-*.key', 'quality:unused-import:app/(dashboard)/layout.tsx:use', 'quality:console.log/debug/info found:app/api/x.ts:30']) assert.equal(customerModule({ name: 'm', findings: [{ rule: id, message: 'x' }] }).findings[0].rule, id, id);
  assert.equal(customerModule({ name: 'm', findings: [{ rule: 'a\nb', message: 'x' }] }).findings[0].rule, undefined);
  assert.equal(value.upgradeHint, undefined);
  assert.ok(!('diagnostic' in value) && !('diagnostic' in value.findings[0]), 'diagnostic is dropped');
  assert.equal(customerModule({ name: 'x', upgradeHint: "Upgrade to Full Scan to see and fix this module's findings." }).upgradeHint, "Upgrade to Full Scan to see and fix this module's findings.");
});
test('a finding\'s file: every relative path passes (parentheses, brackets, @, spaces, dots, unicode); absolute, NUL, newline and `..` do not', () => {
  const ok = ['app/(chat)/api/chat/route.ts', 'app/api/chat/[id]/stream/route.ts', 'app/(dashboard)/layout.tsx', '.env.example', 'pages/[...slug].tsx', 'app/@modal/(.)photo/page.tsx', 'a b/c d.js', '.github/workflows/x.yml', 'src/日本語/ファイル.ts', 'Dockerfile', 'a+b/c.tsx', 'a/b/c'];
  const bad = ['/etc/passwd', '/opt/app/a.js', 'C:\\x\\a.js', 'a/../b.js', '../a.js', 'a\u0000b.js', 'a\nb.js', ''];
  for (const f of ok) assert.equal(customerModule({ name: 'm', findings: [{ message: 'x', file: f }] }).findings[0].file, f, f);
  for (const f of bad) assert.equal(customerModule({ name: 'm', findings: [{ message: 'x', file: f }] }).findings[0].file, null, JSON.stringify(f));
});
test('the engine\'s "N more not shown" notice is never cut: past 200 lines the last line is an authored notice with the true count', () => {
  const trailer = (n) => `info: ${n} more finding(s) not shown — re-scan with the CLI for the full list (gatetest --module m --reporter json)`;
  const lines = Array.from({ length: 250 }, (_, i) => `[error] problem ${i} (a.js:${i + 1})`);
  const out = customerModule({ name: 'm', details: [...lines, trailer(7)] }).details;
  assert.equal(out.length, 200); assert.equal(out[198], '[error] problem 198 (a.js:199)'); assert.equal(out.at(-1), trailer(58), '7 already hidden plus 51 cut');
  assert.equal(customerModule({ name: 'm', details: [...lines.slice(0, 190), trailer(7)] }).details.at(-1), trailer(7), 'under the cap the engine notice stands');
  assert.equal(customerModule({ name: 'm', details: lines }).details.at(-1), trailer(51), 'no engine notice: the serializer writes one');
  assert.equal(customerModule({ name: 'm', details: lines.slice(0, 199) }).details.length, 199, 'exactly under the cap: untouched');
  const many = customerModule({ name: 'm', findings: Array.from({ length: 230 }, (_, i) => ({ message: 'f' + i })) });
  assert.equal(many.findings.length, 200); assert.equal(many.findingsNotShown, 30);
});
test('a throwing getter on one module does not take the response down', () => {
  const bad = { status: 'passed' }; Object.defineProperty(bad, 'name', { get() { throw new Error('boom /var/x'); } });
  const worse = { name: 'ok' }; Object.defineProperty(worse, 'details', { get() { throw new Error('boom /var/y'); } });
  const { value, lines } = quiet(() => customerModules([bad, { name: 'fine', status: 'passed', checks: 1, issues: 0 }, worse]));
  assert.equal(value.length, 3);
  assert.equal(value[1].name, 'fine');
  assert.equal(value[0].crashed, 'could not complete on this scan');
  assert.equal(value[2].name, 'ok');
  assert.equal(value[2].crashed, 'could not complete on this scan');
  assert.doesNotMatch(JSON.stringify(value), /boom|\/var/);
  assert.ok(lines.some((l) => /boom/.test(l)), 'the raw message went to the log');
});
test('the wp not-checked list carries authored sentences; the runner error goes to the log', () => {
  const { deriveWpCoverage } = require('../website/app/wp/wp-scan-state');
  const { value, lines } = quiet(() => deriveWpCoverage({ results: [{ module: 'wpAdmin', checks: [] }], notCheckedModules: [{ module: 'wpVersion', error: `ENOENT: no such file or directory, open '${WORK}/x'` }] }));
  assert.doesNotMatch(JSON.stringify(value), /ENOENT|\/var\/lib/);
  assert.equal(value.notChecked.find((n) => n.module === 'wpVersion').reason, 'the check failed to finish');
  assert.ok(lines.some((l) => /ENOENT/.test(l)));
});
test('the payment-metadata scan error is written as an authored sentence and read through customerFailure', () => {
  const exec = fs.readFileSync(path.join(__dirname, '../website/app/lib/scan-executor.ts'), 'utf8');
  assert.match(exec, /metadata\[scan_error\]", customerFailure\(result\.error\)/);
  assert.doesNotMatch(exec, /Scan crashed: \$\{\(err as Error\)\.message\}/);
  const status = fs.readFileSync(path.join(__dirname, '../website/app/api/scan/status/route.ts'), 'utf8');
  assert.match(status, /customerFailure\(piMeta\.scan_error\)/);
  assert.equal(copy.customerFailure('Scan crashed: ECONNREFUSED 10.0.0.5 at /var/x'), 'This scan could not complete.');
});
test('the hosted MCP endpoint: engine down and a throwing tool answer authored text; a hosted report goes through the serializer', async () => {
  const { createMcpCore } = require('../website/app/lib/mcp-remote-core.cjs');
  const down = createMcpCore({ apiBase: 'https://gt.example', fetchImpl: async () => { throw Object.assign(new Error(`connect ECONNREFUSED 10.0.0.5:443 at ${WORK}/x.js`), { code: 'ECONNREFUSED' }); } });
  const { value } = await (async () => { const orig = console.error; console.error = () => {}; try { return { value: [
    await down.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'check_health', arguments: {} } }, { headers: {} }),
    await down.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'scan_url', arguments: { url: 'https://example.com' } } }, { headers: {} }),
  ] }; } finally { console.error = orig; } })();
  const text = JSON.stringify(value);
  assert.doesNotMatch(text, /ECONNREFUSED|10\.0\.0\.5|\/var\/lib|scan-work/);
  assert.match(text, /unreachable/);
  assert.match(text, /scan_url failed: the tool did not complete/);
  const src = fs.readFileSync(path.join(__dirname, '../website/app/lib/mcp-remote-core.cjs'), 'utf8');
  assert.match(src, /closedBody\(last\.data\)/);
});
test('redactForLog: bare gtmcp_ and npm_ tokens and a password with a space (assembled at run time)', () => {
  const gt = J('gtmcp', '_', 'abcdef0123456789abcdef'); const npm = J('npm', '_', 'abcdefghijklmnopqrstuvwxyz0123');
  const out = redactForLog(`key ${gt} and ${npm} and ${J('post', 'gres')}://user:my pass word@db.internal/x`);
  for (const secret of [gt, npm, 'my pass word']) assert.ok(!out.includes(secret), `${secret.slice(0, 8)} leaked`);
  assert.match(out, /db\.internal/);
});

// ── seventh review: real finding sentences from the engine (axios, healthchecks, gotify-server, the fixture) pass verbatim ──
test('real finding sentences that name env vars, localhost, addresses, CVEs and absolute paths pass through unchanged', () => {
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures', 'real-finding-sentences.json'), 'utf8'));
  assert.ok(real.length >= 18);
  const out = customerModules(real.map((r) => ({ name: r.module, status: 'failed', checks: 1, issues: 1, details: [`[warning] ${r.message}`], findings: [{ rule: 'x', severity: 'warning', message: r.message, file: 'a.js', line: 1 }] })));
  real.forEach((r, i) => {
    assert.equal(out[i].findings[0].message, r.message.slice(0, 400), r.message);
    assert.equal(out[i].details[0], `[warning] ${r.message}`, r.message);
  });
});
test('a diagnostic key on a module or a finding is dropped to the operator log, never serialized', () => {
  const { value, lines } = quiet(() => customerModule({ name: 'agentic', diagnostic: 'ENOENT /var/x', findings: [{ message: 'ok', diagnostic: 'raw provider text' }] }));
  assert.ok(!JSON.stringify(value).includes('ENOENT') && !JSON.stringify(value).includes('raw provider'));
  assert.ok(lines.some((l) => /ENOENT/.test(l)), 'the raw text went to the log');
});

test('hosted MCP: a failed hosted call prints a code sentence or HTTP status, never the body\'s error; get_report and fix_issue print a closed body', async () => {
  const { createMcpCore } = require('../website/app/lib/mcp-remote-core.cjs');
  const RAW = 'connect ECONNREFUSED 10.0.0.5:5432 /var/lib/gatetest/x';
  const body = (status, data) => async (url) => (String(url).includes('/api/mcp/validate') ? { ok: true, status: 200, json: async () => ({ valid: true }) } : { ok: status === 200, status, text: async () => JSON.stringify(data) });
  const call = async (name, args, fetchImpl) => {
    const core = createMcpCore({ apiBase: 'https://gt.example', fetchImpl });
    const orig = console.error; console.error = () => {};
    try { return JSON.stringify(await core.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { headers: { authorization: 'Bearer ' + J('gtmcp', '_', 'a'.repeat(64)) } })); } finally { console.error = orig; }
  };
  for (const t of ['scan_url', 'scan_repo']) {
    const out = await call(t, { url: 'https://example.com', repoUrl: 'https://github.com/o/r' }, body(500, { error: RAW }));
    assert.doesNotMatch(out, /ECONNREFUSED|10\.0\.0\.5|\/var\/lib/); assert.match(out, /HTTP 500/);
  }
  const coded = await call('scan_url', { url: 'https://example.com' }, body(503, { error: RAW, code: 'server_error' }));
  assert.doesNotMatch(coded, /ECONNREFUSED/);
  const fix = await call('fix_issue', { repoUrl: 'https://github.com/o/r', file: 'a.js', issue: 'x' }, body(200, { prUrl: 'https://github.com/o/r/pull/1', reason: RAW, stack: 'at x (/opt/gatetest/a.js:1:2)', filesFixed: 2, errors: ['Skipped src/a.js: connect ECONNREFUSED 10.0.0.5:443'] }));
  assert.match(fix, /pull\/1/); assert.match(fix, /filesFixed/); assert.doesNotMatch(fix, /ECONNREFUSED|opt\/gatetest|\\"stack|\\"reason/);
});

test('hosted MCP get_report keeps the score, grade, counts, header and findings (main\'s keys), dropping only free-text failure keys', async () => {
  const { createMcpCore } = require('../website/app/lib/mcp-remote-core.cjs');
  const data = {
    healthScore: { score: 80, grade: 'B' }, totalFindings: 2, errorCount: 1, warningCount: 1, grade: 'B', gradeColor: 'amber', countLabel: '2 issues', resultHeader: 'o/r @ abc1234',
    partial: { status: 'PARTIAL', sentence: 'Partial: 2 of 9 modules completed.' }, paywall: { remainingCount: 3, fullReportPriceUsd: 99, ctaUrl: '/#pricing' },
    findings: [{ severity: 'error', module: 'headers', title: 'Missing CSP', body: 'No Content-Security-Policy header', ruleKey: 'csp', fix: 'Add a CSP header' }],
    modules: [{ name: 'headers', status: 'failed', checks: 4, issues: 1, details: ['[error] Missing CSP (a.js:1)'], findings: [{ rule: 'csp', severity: 'error', message: 'Missing CSP', file: 'app/(chat)/x.ts', line: 3 }] }],
    error: 'ECONNREFUSED 10.0.0.5', stack: 'at x (/opt/gatetest/a.js:1:2)', hint: 'internal hint', engineMeta: { gateStatus: 'x' }, reason: 'raw reason',
  };
  const fake = async (u) => { const b = String(u).includes('validate') ? { valid: true } : { ...data, error: undefined }; return { ok: true, status: 200, json: async () => b, text: async () => JSON.stringify(b) }; };
  const core = createMcpCore({ apiBase: 'https://gt.example', fetchImpl: fake });
  const auth = { headers: { authorization: 'Bearer ' + J('gtmcp', '_', 'a'.repeat(65)) }, sessionId: 's' };
  await core.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'scan_url', arguments: { url: 'https://a.com' } } }, auth);
  const r = await core.handleRpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_report', arguments: {} } }, auth);
  const text = r.result.content[0].text;
  const body = JSON.parse(text.slice(text.indexOf('```json\n') + 8, text.lastIndexOf('\n```')));
  assert.deepEqual(body.healthScore, { score: 80, grade: 'B' });
  assert.equal(body.totalFindings, 2); assert.equal(body.errorCount, 1); assert.equal(body.grade, 'B'); assert.equal(body.resultHeader, 'o/r @ abc1234');
  assert.equal(body.partial.sentence, 'Partial: 2 of 9 modules completed.'); assert.equal(body.paywall.fullReportPriceUsd, 99);
  assert.equal(body.findings[0].title, 'Missing CSP'); assert.equal(body.findings[0].body, 'No Content-Security-Policy header'); assert.equal(body.findings[0].module, 'headers');
  assert.equal(body.modules[0].findings[0].file, 'app/(chat)/x.ts');
  assert.deepEqual(Object.keys(body).sort(), Object.keys(data).filter((k) => !['error', 'stack', 'hint', 'engineMeta', 'reason'].includes(k)).sort(), 'the only keys gone are the free-text failure keys');
  assert.doesNotMatch(text, /ECONNREFUSED|opt\/gatetest|internal hint|raw reason/);
});

test('the crash-cut sentence names a module by its customer label, never the raw id', () => {
  const sentence = require('../website/app/lib/gate-verdict').partialSentence({ modules: [{ name: 'secretRotation', status: 'skipped', crashed: 'x' }, { name: 'syntax', status: 'passed', checks: 1 }] });
  assert.match(sentence, /\(Secret Rotation\)/);
  assert.doesNotMatch(sentence, /secretRotation|`/);
});

test('GET /api/v1/scans/:id maps the stored summary, reason and error before they leave (found by the assignment-sink walker)', () => {
  const src = fs.readFileSync(path.join(__dirname, '../website/app/api/v1/scans/[id]/route.ts'), 'utf8');
  assert.match(src, /customerScanSummary\(result\.summary\)/);
  assert.match(src, /customerReason\(result\.reason, undefined, "failed"\)/);
  assert.match(src, /customerFailure\(storedError\)/);
  assert.doesNotMatch(src, /response\.error = result\.error|response\.reason = result\.reason \|\|/);
  assert.equal(copy.customerFailure('connect ECONNREFUSED 10.0.0.5:5432 at /var/lib/gatetest/x'), 'This scan could not complete.');
});

test('the support hand-off ticket reports a failure as an authored sentence; the raw text goes to the log', async () => {
  const { sendTicket } = require('../website/app/lib/support/ticket.js');
  const orig = console.error; const lines = []; console.error = (...a) => lines.push(a.join(' '));
  try {
    const t = { conversationId: 'c', summary: 's', transcript: [] };
    const thrown = await sendTicket(t, { deliver: async () => { throw new Error('connect ECONNREFUSED 10.0.0.5:25 at /opt/gatetest/x'); } });
    const refused = await sendTicket(t, { deliver: async () => ({ ok: false, error: 'smtp 550 relay denied for ops@internal.example' }) });
    assert.equal(thrown.error, 'not sent'); assert.equal(refused.error, 'not sent');
    assert.ok(lines.some((l) => /ECONNREFUSED/.test(l)));
  } finally { console.error = orig; }
});
