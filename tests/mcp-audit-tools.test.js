'use strict';

const { describe, it, after } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const fd = require('../src/core/audit-front-door.js');
const { AUDIT_TOOLS, handleListAuditKinds, handleRunAudit } = require('../src/mcp/audit-tools.js');

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-audit-tools-test-'));
after(() => fs.rmSync(scratch, { recursive: true, force: true }));

let scriptCount = 0;
function fakeScript(body) {
  scriptCount += 1;
  const file = path.join(scratch, `fake-${scriptCount}.js`);
  fs.writeFileSync(file, body);
  return file;
}

// A stand-in pack runner: writes a report echoing its argv, then exits with `status`.
function fakePack(reportName, status) {
  return fakeScript(`
    const fs = require('node:fs');
    const path = require('node:path');
    const argv = process.argv.slice(2);
    const outDir = argv.find((a) => a.startsWith('--out-dir=')).slice('--out-dir='.length);
    fs.writeFileSync(path.join(outDir, ${JSON.stringify(reportName)}), JSON.stringify({ argv, outDir }));
    process.exit(${status});
  `);
}

function stubPlan(t, plan, gate = { ok: true }) {
  const planAudit = t.mock.method(fd, 'planAudit', () => plan);
  const checkPaidGate = t.mock.method(fd, 'checkPaidGate', async () => gate);
  return { planAudit, checkPaidGate };
}

const textOf = (res) => res.content[0].text;

describe('MCP audit tools: definitions', () => {
  it('exposes list_audit_kinds and run_audit', () => {
    assert.deepEqual(AUDIT_TOOLS.map((tool) => tool.name), ['list_audit_kinds', 'run_audit']);
    for (const tool of AUDIT_TOOLS) {
      assert.equal(tool.inputSchema.type, 'object');
      assert.ok(tool.description.length > 0);
    }
  });

  it('requires only kind for run_audit and limits the format enum', () => {
    const schema = AUDIT_TOOLS[1].inputSchema;
    assert.deepEqual(schema.required, ['kind']);
    assert.deepEqual(schema.properties.format.enum, ['json', 'md', 'sarif']);
  });
});

describe('handleListAuditKinds', () => {
  it('returns the front-door registry as JSON', (t) => {
    const kinds = [{ kind: 'alpha' }, { kind: 'beta' }];
    t.mock.method(fd, 'listKinds', () => kinds);

    const res = handleListAuditKinds();

    assert.equal(res.isError, undefined);
    assert.equal(res.content[0].type, 'text');
    assert.deepEqual(JSON.parse(textOf(res)), { kinds });
  });
});

describe('handleRunAudit: refusals', () => {
  for (const [label, args] of [
    ['no arguments', undefined],
    ['an empty kind', { kind: '' }],
    ['a non-string kind', { kind: 42 }],
  ]) {
    it(`says NOT CHECKED for ${label} without planning`, async (t) => {
      const planAudit = t.mock.method(fd, 'planAudit', () => ({ ok: false, message: 'unused' }));

      const res = await handleRunAudit(args);

      assert.equal(res.isError, true);
      assert.match(textOf(res), /^NOT CHECKED: no audit kind given/);
      assert.equal(planAudit.mock.callCount(), 0);
    });
  }

  it('says NOT CHECKED for a kind the real registry does not know', async () => {
    const res = await handleRunAudit({ kind: 'definitely-not-a-real-audit-kind' });

    assert.equal(res.isError, true);
    assert.match(textOf(res), /^NOT CHECKED: /);
  });

  it('does not double the NOT CHECKED prefix from the planner', async (t) => {
    stubPlan(t, { ok: false, message: 'NOT CHECKED: input is missing.' });

    const res = await handleRunAudit({ kind: 'alpha' });

    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'NOT CHECKED: input is missing.');
  });

  it('passes normalised options to the planner', async (t) => {
    const { planAudit } = stubPlan(t, { ok: false, message: 'stop' });

    await handleRunAudit({ kind: 'alpha', path: 123 });
    await handleRunAudit({ kind: 'beta', path: '/some/path', format: 'md' });

    assert.deepEqual(planAudit.mock.calls[0].arguments[0], {
      kind: 'alpha', input: null, format: null, out: null, outDir: null, extra: {},
    });
    assert.deepEqual(planAudit.mock.calls[1].arguments[0], {
      kind: 'beta', input: '/some/path', format: 'md', out: null, outDir: null, extra: {},
    });
  });
});

describe('handleRunAudit: single auditors', () => {
  it('returns stdout and forwards the planned args', async (t) => {
    const script = fakeScript('process.stdout.write(JSON.stringify(process.argv.slice(2)));');
    const { checkPaidGate } = stubPlan(t, { ok: true, script, args: ['input-dir', '--format=json'] });

    const res = await handleRunAudit({ kind: 'alpha' });

    assert.equal(res.isError, undefined);
    assert.deepEqual(JSON.parse(textOf(res)), ['input-dir', '--format=json']);
    assert.equal(checkPaidGate.mock.callCount(), 0);
  });

  it('flags a non-zero exit as an error and falls back to stderr', async (t) => {
    const script = fakeScript("process.stderr.write('auditor blew up'); process.exitCode = 3;");
    stubPlan(t, { ok: true, script, args: [] });

    const res = await handleRunAudit({ kind: 'alpha' });

    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'auditor blew up');
  });

  it('says NOT CHECKED when the auditor is killed', { skip: process.platform === 'win32' }, async (t) => {
    const script = fakeScript("process.kill(process.pid, 'SIGKILL');");
    stubPlan(t, { ok: true, script, args: [] });

    const res = await handleRunAudit({ kind: 'alpha' });

    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'NOT CHECKED: the alpha auditor did not finish (killed).');
  });
});

describe('handleRunAudit: packs', () => {
  const packPlan = (script, fmt = 'json') => ({ ok: true, pack: 'demo', script, input: 'input-dir', fmt });

  it('stops at a closed paid gate', async (t) => {
    const { checkPaidGate } = stubPlan(
      t,
      packPlan(path.join(scratch, 'never-run.js')),
      { ok: false, message: 'NOT CHECKED: a key is required.' },
    );

    const res = await handleRunAudit({ kind: 'demo' });

    assert.equal(res.isError, true);
    assert.equal(textOf(res), 'NOT CHECKED: a key is required.');
    assert.deepEqual(checkPaidGate.mock.calls[0].arguments, ['demo']);
  });

  it('rejects a format the MCP tool cannot return', async (t) => {
    stubPlan(t, packPlan(path.join(scratch, 'never-run.js'), 'html'));

    const res = await handleRunAudit({ kind: 'demo' });

    assert.equal(res.isError, true);
    assert.match(textOf(res), /^NOT CHECKED: .*not html\. Nothing was audited\.$/);
  });

  for (const [fmt, reportName] of [['json', 'report.json'], ['md', 'report.md'], ['sarif', 'report.sarif.json']]) {
    it(`returns ${reportName} for ${fmt} and removes the temp directory`, async (t) => {
      stubPlan(t, packPlan(fakePack(reportName, 0), fmt));

      const res = await handleRunAudit({ kind: 'demo' });

      assert.equal(res.isError, undefined);
      const report = JSON.parse(textOf(res));
      assert.deepEqual(report.argv.slice(0, 3), ['input-dir', '--profile=demo', `--format=${fmt}`]);
      assert.equal(fs.existsSync(report.outDir), false);
    });
  }

  for (const status of [1, 2]) {
    it(`keeps the report and sets isError on exit ${status}`, async (t) => {
      stubPlan(t, packPlan(fakePack('report.json', status)));

      const res = await handleRunAudit({ kind: 'demo' });

      assert.equal(res.isError, true);
      assert.equal(JSON.parse(textOf(res)).argv[0], 'input-dir');
    });
  }

  it('says NOT CHECKED with exit code and truncated stderr when no report is written', async (t) => {
    const script = fakeScript("process.stderr.write('x'.repeat(800)); process.exitCode = 4;");
    stubPlan(t, packPlan(script));

    const res = await handleRunAudit({ kind: 'demo' });

    assert.equal(res.isError, true);
    assert.equal(textOf(res), `NOT CHECKED: the demo pack wrote no report (exit 4). ${'x'.repeat(500)}`);
  });
});
