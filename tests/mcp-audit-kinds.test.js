'use strict';
// GT-S.27: MCP list_audit_kinds / run_audit use the same registry as `gatetest audit`.
const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const fd = require('../src/core/audit-front-door');
const { AUDITORS } = require('../src/core/audit-registry');

let mcp;
async function load() { if (!mcp) mcp = await import('../bin/gatetest-mcp.mjs'); return mcp; }

describe('MCP audit tools (GT-S.27)', () => {
  it('lists exactly the kinds `gatetest audit --list` lists', async () => {
    const m = await load();
    const res = m.handleListAuditKinds();
    const kinds = JSON.parse(res.content[0].text).kinds;
    assert.deepEqual(kinds, fd.listKinds());
    assert.ok(kinds.length >= AUDITORS.length && kinds.length > 0);
  });

  it('is a free tool: registered in TOOLS and not gated', async () => {
    const m = await load();
    const names = m.TOOLS.map((t) => t.name);
    assert.ok(names.includes('list_audit_kinds') && names.includes('run_audit'));
    assert.match(fs.readFileSync(path.join(__dirname, '..', 'bin', 'gatetest-mcp.mjs'), 'utf8'), /const GATED_TOOLS = new Set\(\[\]\)/);
  });

  it('runs a kind through the same plan as `gatetest audit <kind>`', async () => {
    const m = await load();
    const e = AUDITORS.find((a) => a.style === 'dir' || a.style === 'dirjson' || a.style === 'file');
    assert.ok(e, 'registry has a simple auditor');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-audit-'));
    try {
      const plan = fd.planAudit({ kind: e.kind, input: dir, format: null, out: null, outDir: null, extra: {} });
      assert.equal(plan.ok, true);
      assert.ok(plan.script.endsWith(`${e.script}.js`), 'plan resolves the registry entry script');
      const res = await m.handleRunAudit({ kind: e.kind, path: dir });
      // Positive control: the auditor really ran and its own report came back,
      // matching what the CLI plan's script prints for the same input.
      const direct = require('node:child_process').spawnSync(process.execPath, [plan.script, ...plan.args], { encoding: 'utf8' });
      const got = JSON.parse(res.content[0].text);
      assert.equal(typeof got.verdict, 'string');
      assert.equal(got.verdict, JSON.parse(direct.stdout).verdict);
      assert.equal(res.isError, direct.status !== 0);
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  it('says NOT CHECKED for a missing kind, unknown kind and missing input', async () => {
    const m = await load();
    for (const args of [{}, { kind: 'no-such-kind' }, { kind: AUDITORS[0].kind, path: '/nonexistent/gt-s27' }]) {
      const res = await m.handleRunAudit(args);
      assert.equal(res.isError, true);
      assert.match(res.content[0].text, /^NOT CHECKED: /);
    }
  });
});
