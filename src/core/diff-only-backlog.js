'use strict';

/**
 * GT-C.14: the legacy backlog view. Diff-only blocking carries findings the diff did not introduce
 * (reported, never blocking, never dropped); this lists them. Read-only over a finished run summary.
 */

function collectLegacyBacklog(summary) {
  const items = [];
  for (const r of (summary && summary.results) || []) {
    for (const c of (r && r.checks) || []) {
      if (!c || c.passed || !c.carried) continue;
      items.push({ module: r.module, name: c.name || '', file: c.file || c.filePath || null, line: Number.isInteger(c.line) ? c.line : null, severity: c.severity || 'error' });
    }
  }
  return items;
}

function formatBacklog(summary, { limit = 200 } = {}) {
  const b = (summary && summary.baseline) || {};
  if (b.diffOnly !== true) {
    return ['', 'Legacy backlog: NOT CHECKED (no PR base resolved; set GATETEST_PR_BASE=<ref>, e.g. origin/main). Every finding blocks.', ''];
  }
  if (b.scopeStatus !== 'scoped') return ['', `Legacy backlog: ${b.note || 'NOT CHECKED: diff scoping unresolved'}`, ''];
  const items = collectLegacyBacklog(summary);
  const lines = ['', `Legacy backlog (ADVISORY, not blocking): ${items.length} finding(s) the diff did not introduce`];
  for (const it of items.slice(0, limit)) lines.push(`  [${it.severity}] ${it.module}${it.name ? ` / ${it.name}` : ''}  ${it.file || '(no file)'}${it.line ? `:${it.line}` : ''}`);
  if (items.length > limit) lines.push(`  ... ${items.length - limit} more (use --json for the full list)`);
  lines.push('');
  return lines;
}

module.exports = { collectLegacyBacklog, formatBacklog };
