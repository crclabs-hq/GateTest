'use strict';
// GT-S.27: offline auditors and packs through the MCP server. One registry:
// everything resolves through src/core/audit-front-door.js, the same module
// `gatetest audit <kind>` runs. Free local stdio tools (GATED_TOOLS stays empty).
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const fd = require('../core/audit-front-door.js');

const AUDIT_TOOLS = [
  {
    name: 'list_audit_kinds',
    description: 'List every offline auditor and audit pack that `gatetest audit <kind>` can run (derived from the same registry; offline, free).',
    inputSchema: { type: 'object', properties: {} },
  },
  {
    name: 'run_audit',
    description: 'Run one offline auditor or audit pack by kind on a local path, exactly as `gatetest audit <kind> <path>` does (same registry entry). Says NOT CHECKED when the kind, the input or a required key is missing. Offline, free.',
    inputSchema: {
      type: 'object',
      properties: {
        kind: { type: 'string', description: 'Audit kind from list_audit_kinds' },
        path: { type: 'string', description: 'Local path the audit reads' },
        format: { type: 'string', enum: ['json', 'md', 'sarif'], description: 'Report format (default json)' },
      },
      required: ['kind'],
    },
  },
];
const auditText = (text, isError = false) => ({ content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) });
const auditNotChecked = (reason) => auditText(`NOT CHECKED: ${reason}`, true);
const PACK_REPORT_FILES = { json: 'report.json', md: 'report.md', sarif: 'report.sarif.json' };

function handleListAuditKinds() {
  return auditText(JSON.stringify({ kinds: fd.listKinds() }, null, 2));
}

async function handleRunAudit(args = {}) {
  if (typeof args.kind !== 'string' || !args.kind) return auditNotChecked('no audit kind given. Call list_audit_kinds. Nothing was audited.');
  const o = { kind: args.kind, input: typeof args.path === 'string' && args.path ? args.path : null, format: args.format || null, out: null, outDir: null, extra: {} };
  const plan = fd.planAudit(o);
  if (!plan.ok) return auditNotChecked(plan.message.replace(/^NOT CHECKED: /, ''));
  if (plan.pack) {
    const gate = await fd.checkPaidGate(plan.pack);
    if (!gate.ok) return auditNotChecked(gate.message.replace(/^NOT CHECKED: /, ''));
    if (!PACK_REPORT_FILES[plan.fmt]) return auditNotChecked(`the MCP tool returns json, md or sarif for packs, not ${plan.fmt}. Nothing was audited.`);
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'gatetest-mcp-audit-'));
    try {
      const r = spawnSync(process.execPath, [plan.script, plan.input, `--profile=${plan.pack}`, `--format=${plan.fmt}`, `--out-dir=${tmp}`], { encoding: 'utf8', timeout: 300000 });
      const file = path.join(tmp, PACK_REPORT_FILES[plan.fmt]);
      if (!fs.existsSync(file)) return auditNotChecked(`the ${plan.pack} pack wrote no report (exit ${r.status}). ${String(r.stderr || '').slice(0, 500)}`);
      return auditText(fs.readFileSync(file, 'utf8'), r.status === 1 || r.status === 2);
    } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
  }
  const r = spawnSync(process.execPath, [plan.script, ...plan.args], { encoding: 'utf8', timeout: 300000 });
  if (r.status === null) return auditNotChecked(`the ${o.kind} auditor did not finish (${r.error ? r.error.message : 'killed'}).`);
  return auditText(r.stdout || r.stderr || '', r.status !== 0);
}

module.exports = { AUDIT_TOOLS, handleListAuditKinds, handleRunAudit };
