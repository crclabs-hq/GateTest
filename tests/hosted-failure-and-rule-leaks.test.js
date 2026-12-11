'use strict';

// Customer-readable failure text, round three (2026-11-23 re-review of PR #10043):
//   1. a finding's `rule` is judged by the same leak check as its message (a box path or a stack line is never printed);
//   2. a failed hosted-MCP call reads the authored sentence for the route's machine `code` (one registry,
//      api-error.js API_ERROR_COPY), or a generic sentence for the status class, never a bare "HTTP 200" and never the
//      route's raw `error`;
//   3. stripWorkRoot removes the workspace root only at a path-segment boundary.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const lib = path.join(__dirname, '../website/app/lib');
const { API_ERROR_COPY, customerHostedFailure } = require(path.join(lib, 'api-error'));
const { stripWorkRoot, isRuleId, customerRuleId } = require(path.join(lib, 'not-checked-copy'));
const { customerFindings } = require(path.join(lib, 'customer-scan-payload'));
const { createMcpCore } = require(path.join(lib, 'mcp-remote-core.cjs'));

const routeDir = path.join(__dirname, '../website/app/api');
const ROUTES = {
  'web/scan': fs.readFileSync(path.join(routeDir, 'web/scan/route.ts'), 'utf8'),
  'playground/scan': fs.readFileSync(path.join(routeDir, 'playground/scan/route.ts'), 'utf8'),
  'scan/preview': fs.readFileSync(path.join(routeDir, 'scan/preview/route.ts'), 'utf8'),
  // The preview's not_checked body is built by the shaper the poll route (GET /api/scan/request/:id) answers with (GT-F.116).
  'lib/preview-result-shape': fs.readFileSync(path.join(lib, 'preview-result-shape.ts'), 'utf8'),
  // The Merjax public gate's refusal body is built once in read-coverage.js and returned by the free routes through it.
  'lib/read-coverage': fs.readFileSync(path.join(lib, 'read-coverage.js'), 'utf8'),
  'scan/guidance': fs.readFileSync(path.join(routeDir, 'scan/guidance/route.ts'), 'utf8'),
  'scan/fix': fs.readFileSync(path.join(routeDir, 'scan/fix/route.ts'), 'utf8'),
};

// code -> the route that returns it. Every entry is checked in both directions below.
const CODE_ROUTES = {
  free_scan_limited: 'playground/scan', private_repo_sign_in: 'lib/read-coverage', url_not_public: 'web/scan', not_checked: 'lib/preview-result-shape',
  scan_auth_invalid: 'web/scan', ai_budget_paused: 'scan/guidance', payment_required: 'scan/fix',
  checkout_invalid: 'scan/fix', payment_not_completed: 'scan/fix', payment_not_checked: 'scan/fix',
  mcp_subscription_inactive: 'scan/fix', mcp_subscription_unverified: 'scan/fix', fix_input_too_large: 'scan/fix',
  fix_model_invalid: 'scan/fix', byok_key_invalid: 'scan/fix', ai_unavailable: 'scan/fix', fix_no_fixable: 'scan/fix',
  fix_no_issues: 'scan/fix', repo_target_mismatch: 'scan/fix', pat_invalid_shape: 'scan/fix', pat_rejected: 'scan/fix',
  repo_access_denied: 'scan/fix', repo_probe_failed: 'scan/fix', repo_credential_missing: 'scan/fix',
  repo_host_unsupported: 'scan/fix', repo_access_not_checked: 'scan/fix', base_branch_unresolved: 'scan/fix',
  delivery_not_marked: 'scan/fix', branch_create_failed: 'scan/fix', fix_budget_exhausted: 'scan/fix',
};

const RAW = 'ZZ_RAW_42 at /opt/gatetest/website/x.js:1:1';
const mk = (status, body) => async (u) => {
  const isKey = u.includes('validate');
  const b = isKey ? { valid: true } : body;
  return { ok: isKey || status === 200, status, json: async () => b, text: async () => JSON.stringify(b), headers: { get: () => null } };
};
const auth = { headers: { authorization: `Bearer gtmcp_${'a'.repeat(64)}` } };
async function call(status, body, name, args) {
  const real = console.error; console.error = () => {};
  try {
    const core = createMcpCore({ fetchImpl: mk(status, body) });
    const r = await core.handleRpc({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } }, { ...auth, sessionId: `s-${name}-${status}` });
    return r.result.content[0].text;
  } finally { console.error = real; }
}
const TOOLS = [['scan_url', { url: 'https://a.com' }], ['scan_repo', { repoUrl: 'https://github.com/o/r' }], ['explain_finding', { module: 'm', detail: 'd' }], ['fix_issue', { repoUrl: 'https://github.com/o/r', file: 'a.js', issue: 'i' }]];

test('every code a route returns is in the registry, and every registry code listed here is returned by its route', () => {
  for (const [name, src] of Object.entries(ROUTES)) {
    for (const m of src.matchAll(/\bcode: "([a-z_]+)"/g)) assert.ok(API_ERROR_COPY[m[1]], `${name} returns code "${m[1]}" with no sentence in api-error.js`);
  }
  for (const [code, route] of Object.entries(CODE_ROUTES)) {
    assert.ok(typeof API_ERROR_COPY[code] === 'string' && API_ERROR_COPY[code].length > 20, `${code} has an authored sentence`);
    assert.match(ROUTES[route], new RegExp(`["']${code}["']`), `${route} must return ${code}`);
    assert.doesNotMatch(API_ERROR_COPY[code], /\/(?:opt|var|tmp|home)\/|node:|\bat \S+:\d+/, `${code} sentence names nothing internal`);
  }
});

test('the free routes return the Merjax gate refusal through the one builder, not a second copy of its code', () => {
  for (const r of ['playground/scan']) assert.match(ROUTES[r], /merjaxGateRefusal/, `${r} must use merjaxGateRefusal`);
  assert.doesNotMatch(ROUTES['playground/scan'], /private_repo_sign_in/);
});

test('the MCP renders the registry sentence for every code, on every tool, and never the raw error', async () => {
  for (const code of Object.keys(CODE_ROUTES)) {
    for (const [name, args] of TOOLS) {
      const t = await call(400, { error: RAW, hint: RAW, reason: RAW, code }, name, args);
      assert.ok(t.includes(API_ERROR_COPY[code]), `${name} ${code}: ${t}`);
      assert.doesNotMatch(t, /ZZ_RAW|\/opt\/gatetest/);
    }
  }
});

test('429 carries its wait as a number; a 200 with an error body and a bodyless refusal are never a bare HTTP line', async () => {
  const t429 = await call(429, { error: 'Too many free scans', code: 'free_scan_limited', retryAfter: 7 }, 'scan_repo', TOOLS[1][1]);
  assert.match(t429, /Too many free scans\. Wait a few seconds and try again\. \(try again in about 7 seconds\)/);
  assert.match(await call(429, { error: RAW, retryAfter: 12 }, 'scan_url', TOOLS[0][1]), /try again in about 12 seconds/);
  assert.doesNotMatch(await call(429, { error: RAW, retryAfter: 'soon /opt/gatetest/x' }, 'scan_url', TOOLS[0][1]), /soon|opt/, 'a non-number wait is not carried');
  for (const [status, body, re] of [
    [200, { error: RAW }, /could not complete/i],
    [500, { error: RAW }, /HTTP 500\)\. Try again later; contact support/],
    [404, { message: 'Repository not found or private' }, /HTTP 404\)\. Check the input and try again, or contact support/],
    [403, { error: RAW, code: 'not_a_code' }, /not authorised\. Check the key or token/],
    [402, {}, /subscription is required/],
  ]) {
    const t = await call(status, body, 'scan_repo', TOOLS[1][1]);
    assert.match(t, re, `${status}: ${t}`);
    assert.doesNotMatch(t, /ZZ_RAW|\/opt\/|Repository not found or private/);
    assert.doesNotMatch(t, /failed: HTTP \d+$/, 'never a bare status');
  }
  assert.match(customerHostedFailure(0, null), /did not complete/);
});

test('control: a success body still reads as a report, and a real authored 200 failure keeps its sentence', async () => {
  const ok = await call(200, { healthScore: { score: 80, grade: 'B' }, totalFindings: 0, errorCount: 0, warningCount: 0, findings: [] }, 'scan_url', TOOLS[0][1]);
  assert.match(ok, /Health score:\*\* 80\/100/);
  const authored = 'Cannot access o/r: repository not found (check the owner and name)';
  assert.match(await call(200, { error: authored }, 'scan_repo', TOOLS[1][1]), /repository not found \(check the owner and name\)/);
});

// 41 probes from the 2026-11-23 re-reviews plus 60 more: none may pass as a rule id.
const NOT_RULES = [
  RAW, 'rule at /var/lib/gatetest/x', 'Error: boom at handler (/app/x.js:1:2)', 'node:internal/x', 'C:\\gatetest\\x.js', 'C:\\Users\\bob\\x',
  'file:///opt/gatetest/x.js', '/home/ubuntu/gatetest/x', '/Users/tallrig/gatetest/x', '/tmp/gatetest-scan-Ab12Cd/src/a.js', '/root/.ssh/id_rsa',
  '/proc/self/environ', 'DATABASE_URL=postgres://u:p@h/db', 'ANTHROPIC_API_KEY=sk-ant-xxx', 'at Object.<anonymous> (/opt/gatetest/x.js:1:1)',
  'at Object.<anonymous>', 'at foo /opt/gatetest/x.js:1:1', '    at async handler (file:///opt/gatetest/website/x.js:3:4)',
  'error: relation "scan_queue" does not exist', 'SELECT * FROM users WHERE id = 1', 'https://x.io/cb?token=abcd1234',
  '\u2215opt\u2215gatetest\u2215x', '\uFF0Fopt\uFF0Fgatetest\uFF0Fx', '\uFF0Fopt/gatetest/x', 'TypeError: x is not a function', 'Error: boom',
  'at handler (/app/x.js:1:2)', 'at handler (C:\\app\\x.js:1:2)', 'at handler (file:///app/x.js:1:2)', 'at new Foo (<anonymous>)',
  'at Module._compile (node:internal/modules/cjs/loader:1:1)', '/opt/gatetest', '/OPT/gatetest/x', '/opt//gatetest/x', '/opt/./gatetest/x',
  '/opt/gatetest-1/x', '/srv/gatetest/x.js:1:1', 'x at /srv/x.js:3:4', 'ENOENT: /opt/gatetest/.env.local',
  // 60 more: absolute roots on Linux, macOS and Windows, UNC, home, env, connection strings, tokens, mail, addresses, traces, SQL, HTML, junk.
  '/etc/passwd', '/usr/local/bin/node', '/var/log/syslog', '/mnt/data/x', '/Library/Keychains/x', '/Volumes/Mac/x', '/private/var/folders/x', '/app/server.js',
  'quality:/etc/passwd', 'quality:x /opt/gatetest/y', 'quality:(/srv/app/x.js)', 'quality:"/var/lib/x"', 'quality:a|/tmp/x', 'quality:a,/tmp/x',
  'D:\\work\\x.js', 'C:/Users/bob/x', '\\\\server\\share\\x', '//server/share/x', 'quality://server/share', '~/.ssh/id_rsa', '~root/x', 'quality:~/.aws/credentials',
  'quality:../../etc/passwd', 'quality:a/../b', 'quality:a/./b', 'quality:a//b', 'quality:..',
  'API_KEY=abc123', 'quality:API_KEY=abc123', 'quality:token=abc', 'PASSWORD: hunter2', 'quality:password: hunter2',
  'postgres://u:p@db.internal:5432/x', 'quality:redis://10.0.0.5:6379', 'quality:mongodb+srv://u:p@c.x.net/db',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij', 'quality:eyJhbGciOiJIUzI1NiJ9', 'sk-ant-api03-abcdefgh', 'quality:ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'quality:AKIAABCDEFGHIJKLMNOP',
  'security:bob@example.com', 'quality:admin@corp.io', '10.0.0.5:5432', 'quality:192.168.1.1:3000', 'quality:host 10.1.2.3',
  'at async Promise.all (index 0)', 'at new Server (/srv/a.js:1:1)', 'quality:at Object.run (a.js:1:2)', 'quality: at f (x.js:3:4)',
  'File "/app/main.py", line 3, in <module>', 'Traceback (most recent call last):', 'java.lang.NullPointerException: x', 'at com.acme.Main.run(Main.java:12)',
  'goroutine 1 [running]:', 'main.go:12:3: undefined: x', 'panic: runtime error: index out of range',
  'ERROR: duplicate key value violates unique constraint "users_pkey"', 'psql: error: connection refused', 'relation "scan_queue" does not exist',
  '<script>alert(1)</script>', '<b>x</b>', 'quality:<img src=x>', '`rm -rf /`', 'quality:$(whoami)', 'quality:a;b', 'quality:a&b=c', 'quality:a?b',
  'quality:' + 'x!%^&=?<>;\\'.repeat(20), 'x'.repeat(199), 'quality:' + 'a'.repeat(199), '\u0000quality:a', 'quality:a\nb', ' quality:a', 'quality:a ', 'quality:\u0430bc',
  '', ' ', ':', 'quality:a  b',
];

test('a rule that is not a real id becomes the module id; a real id is untouched (positive check, control pair)', () => {
  assert.ok(NOT_RULES.length >= 101);
  const passed = NOT_RULES.filter((r) => isRuleId(r));
  assert.deepEqual(passed, [], 'these passed as a rule id');
  for (const rule of NOT_RULES) {
    const [f] = customerFindings([{ rule, module: 'syntax', severity: 'error', message: 'real finding', file: 'a.js', line: 3 }], { workspaceRoot: '/tmp/gatetest-scan-Ab12Cd' });
    assert.equal(f.rule, 'syntax', `${JSON.stringify(rule)} -> ${f.rule}`);
    assert.equal(f.message, 'real finding'); assert.equal(f.file, 'a.js'); assert.equal(f.line, 3); assert.equal(f.severity, 'error');
  }
  assert.equal(customerFindings([{ rule: RAW, severity: 'warning', message: 'm' }])[0].rule, undefined);
  assert.equal(customerRuleId(RAW, 'syntax'), 'syntax');
  assert.equal(customerRuleId(undefined, 'syntax'), 'syntax');
  assert.equal(customerRuleId(RAW, 'a/b'), undefined);
  const real = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/real-rule-ids.json'), 'utf8'));
  assert.ok(real.length >= 1200, `${real.length} distinct real ids (six third-party repos plus the fixtures run)`);
  assert.deepEqual(real.filter((r) => !isRuleId(r)), [], 'a real engine rule id changed');
  for (const rule of ['secrets:gitignore-*.key', 'quality:unused-import:app/(dashboard)/layout.tsx:use', 'syntax:parse-error', 'dependencies:node-fetch@2.6.0', 'quality:handler at-risk', 'secrets', 'quality:routes/[id].tsx:4']) {
    assert.equal(isRuleId(rule), true, rule);
  }
});

const ATTACKS = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/rule-id-attacks.json'), 'utf8'));
test('a fake namespace carries nothing; a real namespace carries only what the rest grammar allows (control pair, stated limit)', () => {
  assert.ok(ATTACKS.fakePrefix.length >= 77 && ATTACKS.realPrefixRejected.length + ATTACKS.realPrefixKnownLimit.length >= 40);
  assert.deepEqual(ATTACKS.fakePrefix.filter((s) => isRuleId(s)), [], 'an invented first segment passed');
  assert.deepEqual(ATTACKS.realPrefixRejected.filter((s) => isRuleId(s)), [], 'hostile text behind a real namespace passed');
  // The remaining guarantee: behind a REAL namespace, letters, spaces, dots and slashes are indistinguishable from a customer's
  // own relative path or a rule's own wording (`security:opt/x.js`), so they pass. They are safe because the engine never appends
  // error text after a namespace: a failed module's text is its `message` and `diagnostic` (src/core/diagnostic.js), a check name
  // is built from rule constants plus the customer's own file path and link text (src/modules/*, KI 223). That is checked by
  // review of the producers, not proven by a test.
  assert.deepEqual(ATTACKS.realPrefixKnownLimit.filter((s) => !isRuleId(s)), [], 'the documented limit changed: update the doc comment in not-checked-copy.js');
  assert.equal(customerRuleId(ATTACKS.fakePrefix[3], 'syntax'), 'syntax');
});

test('stripWorkRoot removes the root at a path-segment boundary only (control pair)', () => {
  const root = '/tmp/gatetest-scan-Ab12Cd';
  assert.equal(stripWorkRoot(`see ${root}/src/x.js:3`, root), 'see src/x.js:3');
  assert.equal(stripWorkRoot(`see /private${root}/src/x.js`, root), 'see src/x.js', 'the realpath twin');
  assert.equal(stripWorkRoot(`see ${root}-backup/x`, root), `see ${root}-backup/x`, 'a longer name is not the root');
  assert.equal(stripWorkRoot(`${root}2/x`, root), `${root}2/x`);
  assert.equal(stripWorkRoot(`/opt${root}/x`, root), `/opt${root}/x`, 'the root must start a path');
  assert.equal(stripWorkRoot(root, root), '.', 'a finding that is exactly the root names the repository root');
  assert.equal(stripWorkRoot(`${root}/`, root), '.');
  assert.equal(stripWorkRoot(`in ${root} here`, root), 'in . here');
  assert.equal(stripWorkRoot(`a ${root}/x.js and ${root}/y.js`, root), 'a x.js and y.js');
  assert.equal(stripWorkRoot(`in ${root}.`, root), 'in .', 'a root at the end of a sentence');
  assert.equal(stripWorkRoot(`${root}//a.js`, root), 'a.js', 'doubled slashes go with the root');
  assert.equal(stripWorkRoot(`${root}.bak/x`, root), `${root}.bak/x`, 'a dotted sibling is not the root');
  assert.equal(stripWorkRoot('nothing here', root), 'nothing here');
  const [f] = customerFindings([{ rule: 'r', severity: 'error', message: root, file: 'a.js', line: 1 }], { workspaceRoot: root });
  assert.equal(f.message, '.');
});
