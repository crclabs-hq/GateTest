'use strict';

/**
 * Agent Config Security Runner (GT-S.9).
 *
 * Bridges `src/core/agent-config-analyzer.js` (structured JSON.parse + shared
 * shell AST parser) into GateTest's `TestResult` contract with canonical OOM
 * bounds (`safeReadTextFile`), honest `notChecked` recording, and Doctrine 16
 * report-only warning severity.
 *
 * Emits strictly under the registered `agentic:` namespace:
 *   - agentic:agent-config:allow-all-permissions
 *   - agentic:agent-config:hook-curl-pipe-shell
 *   - agentic:agent-config:skip-permissions-flag
 *   - agentic:agent-config:unpinned-mcp-server
 *   - agentic:agent-config:not-checked
 */

const { repoRelative } = require('./repo-path');
const { pathInScope } = require('./scan-paths');
const {
  safeReadTextFile,
  recordFileNotChecked,
  resolveProjectRoot,
  ensureResult,
} = require('./module-file-guard');
const {
  RULE_IDS,
  discoverAgentConfigFiles,
  analyzeAgentConfigContent,
} = require('./agent-config-analyzer');

const RULE_CHECK_IDS = Object.freeze({
  [RULE_IDS.ALLOW_ALL_PERMISSIONS]: 'agentic:agent-config:allow-all-permissions',
  [RULE_IDS.HOOK_CURL_PIPE_SHELL]: 'agentic:agent-config:hook-curl-pipe-shell',
  [RULE_IDS.SKIP_PERMISSIONS_FLAG]: 'agentic:agent-config:skip-permissions-flag',
  [RULE_IDS.UNPINNED_MCP_SERVER]: 'agentic:agent-config:unpinned-mcp-server',
});

const SUGGESTIONS = Object.freeze({
  [RULE_IDS.ALLOW_ALL_PERMISSIONS]: 'Replace wildcard or bypass-all permissions with an explicit, least-privilege tool allowlist.',
  [RULE_IDS.HOOK_CURL_PIPE_SHELL]: 'Download, verify checksum/signature, and inspect scripts instead of piping curl/wget output into a shell.',
  [RULE_IDS.SKIP_PERMISSIONS_FLAG]: 'Remove permission-bypass flags (--dangerously-skip-permissions, --yolo, --allow-all-tools) from committed hooks and scripts.',
  [RULE_IDS.UNPINNED_MCP_SERVER]: 'Pin MCP server packages to an exact semver version or immutable sha256 digest.',
});

function resolveFindingLine(content, finding) {
  const loc = String((finding && finding.location) || '');
  if (loc.startsWith('line ')) {
    const parsed = Number.parseInt(loc.slice(5), 10);
    if (Number.isInteger(parsed) && parsed > 0) return parsed;
  }
  if (typeof content !== 'string' || !content) return 1;
  const lines = content.split(/\r?\n/);
  const needles = [];
  if (finding && typeof finding.evidence === 'string' && finding.evidence.trim()) {
    const ev = finding.evidence.trim();
    needles.push(ev);
    const eq = ev.indexOf('=');
    if (eq > 0) needles.push(`"${ev.slice(0, eq)}"`);
    const sp = ev.indexOf(' ');
    if (sp > 0) needles.push(ev.slice(sp + 1));
  }
  const seg = loc.split('.').pop();
  if (seg) {
    const cleanSeg = seg.split('[')[0];
    if (cleanSeg) needles.push(`"${cleanSeg}"`);
  }
  for (const needle of needles) {
    if (!needle) continue;
    const idx = lines.findIndex((line) => line.includes(needle));
    if (idx >= 0) return idx + 1;
  }
  return 1;
}

function recordUnparsedFile(result, rel, reason) {
  const name = `agentic:agent-config:not-checked:${rel}`;
  if (Array.isArray(result.checks) && result.checks.some((c) => c.name === name)) return;
  result.addCheck(name, false, {
    severity: 'info',
    notChecked: true,
    file: rel,
    reason: String(reason || 'parse-error'),
    message: `${rel} not checked: ${reason || 'agent config could not be parsed'}`,
  });
}

function auditAgentConfigs(result, config, opts = {}) {
  const safeResult = ensureResult(result);
  const projectRoot = resolveProjectRoot(config);
  const scanPathFilter = opts.scanPathFilter || null;
  const changedFilesAbs = opts.changedFilesAbs instanceof Set ? opts.changedFilesAbs : null;
  const maxBytes = typeof opts.maxBytes === 'number' && opts.maxBytes > 0 ? opts.maxBytes : undefined;
  const emitCleanCheck = opts.emitCleanCheck !== false;
  const emitNoFilesCheck = opts.emitNoFilesCheck !== false;

  let files = discoverAgentConfigFiles(projectRoot);
  if (scanPathFilter) {
    files = files.filter((abs) => pathInScope(scanPathFilter, repoRelative(projectRoot, abs)));
  }
  if (changedFilesAbs) {
    files = files.filter((abs) => changedFilesAbs.has(abs));
  }

  if (files.length === 0) {
    if (emitNoFilesCheck) {
      safeResult.addCheck('agentic:agent-config:no-files', true, {
        severity: 'info',
        notApplicable: true,
        message: 'No agent configuration files found to audit',
      });
    }
    return { status: 'NOT APPLICABLE', checkedCount: 0, findingsCount: 0, unparsedCount: 0 };
  }

  let checkedCount = 0;
  let findingsCount = 0;
  let unparsedCount = 0;

  for (const absPath of files) {
    const rel = repoRelative(projectRoot, absPath);
    const read = maxBytes ? safeReadTextFile(absPath, maxBytes) : safeReadTextFile(absPath);
    if (!read.ok) {
      unparsedCount += 1;
      recordFileNotChecked(safeResult, 'agentic:agent-config', rel, read);
      continue;
    }

    const analysis = analyzeAgentConfigContent(rel, read.content);
    checkedCount += analysis.checkedCount;

    for (const unparsed of analysis.unparsedFiles) {
      unparsedCount += 1;
      recordUnparsedFile(safeResult, unparsed.file || rel, unparsed.reason);
    }

    for (const finding of analysis.findings) {
      findingsCount += 1;
      const checkId = RULE_CHECK_IDS[finding.ruleId] || 'agentic:agent-config:not-checked';
      const line = resolveFindingLine(read.content, finding);
      safeResult.addCheck(checkId, false, {
        severity: 'warning',
        impact: finding.severity || 'high',
        verdictSource: 'deterministic',
        ruleId: checkId,
        file: rel,
        line,
        location: finding.location,
        evidence: finding.evidence,
        message: finding.message,
        suggestion: SUGGESTIONS[finding.ruleId] || 'Harden the agent configuration file to follow least-privilege and pinned-dependency practices.',
      });
    }
  }

  if (findingsCount === 0 && unparsedCount === 0 && checkedCount > 0) {
    if (emitCleanCheck) {
      safeResult.addCheck('agentic:agent-config:clean', true, {
        severity: 'info',
        message: `Agent configuration audit passed (${checkedCount} file${checkedCount === 1 ? '' : 's'} checked, 0 issues)`,
      });
    }
    return { status: 'PASSED', checkedCount, findingsCount, unparsedCount };
  }

  const status = findingsCount > 0 ? 'BLOCKED' : 'NOT CHECKED';
  return { status, checkedCount, findingsCount, unparsedCount };
}

module.exports = {
  RULE_CHECK_IDS,
  resolveFindingLine,
  auditAgentConfigs,
};
