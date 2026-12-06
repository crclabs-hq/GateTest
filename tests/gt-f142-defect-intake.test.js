'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
  DEFAULT_DEFECT_REPO, MAX_PAYLOAD_BYTES, DEFECT_INTAKE_TOOL_SPEC,
  validateDefectReport, defectFingerprint, fingerprintMarker, handleDefectIntake, toMcpToolResult,
} = require('../src/core/defect-intake');

const BASE_TIME = Date.parse('2026-12-01T12:00:00Z');
const DAY_MS = 86400000;

function sampleReport(overrides = {}) {
  return {
    module: 'security',
    rule: 'sql-injection-taint',
    reproduction: 'const q = db.prepare("SELECT * FROM users WHERE id = ?").get(req.params.id);',
    expected: 'Parameterized query should pass without blocking.',
    actual: 'Rule reported a blocking SQL injection finding on line 1.',
    repo: 'acme/api',
    severity: 'high',
    engineVersion: '1.68.0',
    ...overrides,
  };
}

function makeMemoryBridge(initialIssues = []) {
  const issues = initialIssues.map((it) => ({ ...it }));
  const comments = [];
  const calls = { list: 0, create: 0, comment: 0 };
  let nextNumber = issues.reduce((max, i) => Math.max(max, i.number || 0), 100) + 1;
  return {
    issues, comments, calls,
    async listIssues(owner, repo) {
      calls.list += 1;
      return issues.filter((i) => i.owner === owner && i.repo === repo);
    },
    async createIssue(owner, repo, payload) {
      calls.create += 1;
      const num = nextNumber++;
      const created = {
        owner, repo, number: num, state: 'open',
        title: payload.title, body: payload.body, labels: payload.labels,
        createdAt: new Date(BASE_TIME).toISOString(),
        html_url: `https://merjax.com/${owner}/${repo}/issues/${num}`,
      };
      issues.push(created);
      return created;
    },
    async addIssueComment(owner, repo, issueNumber, body) {
      calls.comment += 1;
      comments.push({ owner, repo, issueNumber, body });
      return { html_url: `https://merjax.com/${owner}/${repo}/issues/${issueNumber}#comment-${comments.length}` };
    },
  };
}

describe('[GT-F.142] defect-intake MCP tool core', () => {
  it('POSITIVE CONTROL 1: creates 1 issue on ccantynz/gatetest with fingerprint marker and schema', async () => {
    assert.equal(DEFECT_INTAKE_TOOL_SPEC.name, 'report_defect');
    assert.deepEqual(DEFECT_INTAKE_TOOL_SPEC.inputSchema.required, ['module', 'rule', 'reproduction', 'expected', 'actual']);
    assert.deepEqual(DEFAULT_DEFECT_REPO, { owner: 'ccantynz', repo: 'gatetest' });

    const bridge = makeMemoryBridge();
    const report = sampleReport();
    const expectedFp = defectFingerprint(report);
    assert.match(expectedFp, /^gt-defect:[0-9a-f]{12}$/);
    assert.equal(defectFingerprint({ module: ' Security ', rule: 'SQL-INJECTION-TAINT', repo: 'ACME/API' }), expectedFp);

    const res = await handleDefectIntake(report, { bridge, token: 'test-cred-token', now: () => BASE_TIME });
    assert.equal(res.ok, true);
    assert.equal(res.action, 'created');
    assert.equal(res.deduplicated, false);
    assert.equal(res.issueNumber, 101);
    assert.equal(res.fingerprint, expectedFp);
    assert.equal(res.repo, 'ccantynz/gatetest');
    assert.deepEqual([bridge.calls.create, bridge.calls.comment], [1, 0]);
    assert.deepEqual(bridge.issues[0].labels, ['defect-intake', 'security']);
    assert.ok(bridge.issues[0].body.includes(fingerprintMarker(expectedFp)));

    const mcp = toMcpToolResult(res);
    assert.equal(mcp.isError, undefined);
    assert.equal(JSON.parse(mcp.content[0].text).issueNumber, 101);
  });

  it('DEDUPE CONTROL 2: repeat inside 14d comments instead; closed or expired creates fresh issue', async () => {
    const bridge = makeMemoryBridge();
    const report = sampleReport();

    const first = await handleDefectIntake(report, { bridge, token: 'test-cred-token', now: () => BASE_TIME });
    assert.equal(first.action, 'created');
    assert.equal(first.issueNumber, 101);

    // Repeat 5 days later inside 14-day window -> comment on existing issue #101.
    const repeat = await handleDefectIntake(
      sampleReport({ actual: 'Still failing on engine 1.68.1.' }),
      { bridge, token: 'test-cred-token', now: () => BASE_TIME + 5 * DAY_MS },
    );
    assert.equal(repeat.ok, true);
    assert.equal(repeat.action, 'commented');
    assert.equal(repeat.deduplicated, true);
    assert.equal(repeat.issueNumber, 101);
    assert.equal(repeat.fingerprint, first.fingerprint);
    assert.deepEqual([bridge.calls.create, bridge.calls.comment], [1, 1]);

    // Outside 14-day window (15 days later) -> creates fresh issue #102.
    const expired = await handleDefectIntake(report, { bridge, token: 'test-cred-token', dedupeWindowDays: 14, now: () => BASE_TIME + 15 * DAY_MS });
    assert.deepEqual([expired.action, expired.deduplicated, expired.issueNumber], ['created', false, 102]);

    // Closed prior issue -> creates fresh issue #103.
    bridge.issues[1].state = 'closed';
    const reopened = await handleDefectIntake(report, { bridge, token: 'test-cred-token', now: () => BASE_TIME + 16 * DAY_MS });
    assert.deepEqual([reopened.action, reopened.deduplicated, reopened.issueNumber], ['created', false, 103]);
    assert.equal(bridge.calls.create, 3);
  });

  it('DEDUPE CONTROL 2b: supports bridge.findOpenIssueByFingerprint directly', async () => {
    const commented = [];
    const fp = defectFingerprint(sampleReport());
    const bridge = {
      async findOpenIssueByFingerprint(_owner, _repo, gotFp) {
        assert.equal(gotFp, fp);
        return { number: 77, state: 'open', createdAt: new Date(BASE_TIME - 2 * DAY_MS).toISOString() };
      },
      async createIssue() { throw new Error('should not create'); },
      async addIssueComment(_owner, _repo, num, body) {
        commented.push({ num, body });
        return { url: `https://merjax.com/ccantynz/gatetest/issues/${num}#c1` };
      },
    };
    const res = await handleDefectIntake(sampleReport(), { bridge, token: 'test-cred-token', now: () => BASE_TIME });
    assert.equal(res.action, 'commented');
    assert.equal(res.deduplicated, true);
    assert.equal(res.issueNumber, 77);
    assert.equal(commented.length, 1);
  });

  it('VALIDATION & SECURITY CONTROL 3: rejects missing fields, oversized payloads, and raw secrets fail-closed', async () => {
    const bridge = makeMemoryBridge();

    const missingExpected = await handleDefectIntake(sampleReport({ expected: '   ' }), { bridge, token: 'tok' });
    assert.equal(missingExpected.ok, false);
    assert.equal(missingExpected.reason, 'validation_failed');

    const missingRepro = await handleDefectIntake(sampleReport({ reproduction: '' }), { bridge, token: 'tok' });
    assert.equal(missingRepro.ok, false);
    assert.equal(missingRepro.reason, 'validation_failed');

    const oversized = await handleDefectIntake(sampleReport({ reproduction: 'x'.repeat(MAX_PAYLOAD_BYTES + 64) }), { bridge, token: 'tok' });
    assert.equal(oversized.ok, false);
    assert.equal(oversized.reason, 'payload_too_large');

    const fakeSecret = ['gh', 'p_', 'A'.repeat(36)].join('');
    const secretHit = await handleDefectIntake(sampleReport({ reproduction: `const auth = "${fakeSecret}";` }), { bridge, token: 'tok' });
    assert.equal(secretHit.ok, false);
    assert.equal(secretHit.reason, 'secret_detected');
    assert.equal(JSON.stringify(secretHit).includes(fakeSecret), false, 'error output must never echo raw secret');

    const hostToken = ['gl', 'c_', 'a1b2c3d4'.repeat(8)].join('');
    assert.equal(validateDefectReport(sampleReport({ reproduction: `MERJAX_API_TOKEN=${hostToken}` })).reason, 'secret_detected');
    assert.equal(validateDefectReport(sampleReport()).ok, true);
    assert.equal(bridge.calls.list + bridge.calls.create + bridge.calls.comment, 0);
  });

  it('HONESTY CONTROL 4: missing credential or bridge returns not_checked with 0 outbound calls', async () => {
    const bridge = makeMemoryBridge();

    const noToken = await handleDefectIntake(sampleReport(), { bridge });
    assert.deepEqual(noToken, { ok: false, checked: false, status: 'not_checked', reason: 'no_git_host_credential' });

    const blankToken = await handleDefectIntake(sampleReport(), { bridge, token: '   ' });
    assert.equal(blankToken.status, 'not_checked');
    assert.equal(blankToken.checked, false);

    const noBridge = await handleDefectIntake(sampleReport(), { token: 'test-cred-token' });
    assert.equal(noBridge.status, 'not_checked');
    assert.equal(noBridge.checked, false);
    assert.equal(bridge.calls.list + bridge.calls.create + bridge.calls.comment, 0);

    const failingBridge = {
      async listIssues() { throw new Error('ECONNREFUSED'); },
      async createIssue() { return {}; },
      async addIssueComment() { return {}; },
    };
    const errRes = await handleDefectIntake(sampleReport(), { bridge: failingBridge, token: 'tok' });
    assert.deepEqual([errRes.ok, errRes.checked, errRes.status, errRes.reason], [false, false, 'not_checked', 'bridge_error']);
  });

  it('PRODUCTION WIRING CONTROL 5: bin/gatetest-mcp.mjs registers and dispatches report_defect + Merjax HTTP bridge works', async () => {
    const mcp = await import('../bin/gatetest-mcp.mjs');
    const tool = mcp.TOOLS.find((t) => t.name === 'report_defect');
    assert.ok(tool, 'report_defect must be registered in bin/gatetest-mcp.mjs TOOLS');
    assert.deepEqual(tool.inputSchema.required, ['module', 'rule', 'reproduction', 'expected', 'actual']);

    const bridge = makeMemoryBridge();
    const okRes = await mcp.handleReportDefect(sampleReport(), { bridge, token: 'test-token', now: () => BASE_TIME });
    assert.equal(okRes.isError, undefined);
    const parsedOk = JSON.parse(okRes.content[0].text);
    assert.deepEqual([parsedOk.ok, parsedOk.action, parsedOk.issueNumber], [true, 'created', 101]);

    const noCredRes = await mcp.handleReportDefect(sampleReport(), { bridge, token: '', env: {} });
    assert.equal(noCredRes.isError, undefined);
    assert.equal(JSON.parse(noCredRes.content[0].text).status, 'not_checked');

    const badRes = await mcp.handleReportDefect({ module: 'security' }, { bridge, token: 'test-token' });
    assert.equal(badRes.isError, true);
    assert.equal(JSON.parse(badRes.content[0].text).reason, 'validation_failed');
  });
});
