/**
 * Bulk-copy formatters — pure functions used by CopyButton hosts to
 * render arrays of findings / log lines / etc. as paste-anywhere
 * markdown.
 *
 * Why a separate file: the React components live under .tsx and can't
 * be require()'d from node:test without a JSX loader. Keeping the
 * pure formatters here lets the test runner exercise them directly.
 *
 * Used by: FindingsPanel (header bulk-copy button), LiveScanTerminal
 * (transcript copy), and the AIBuilderHandoff component.
 */

function singleLine(value) {
  return String(value ?? '').replace(/[\r\n]+/g, ' ').trim();
}

function inlineCode(value) {
  const s = singleLine(value);
  if (!s.includes('`')) return `\`${s}\``;
  const runs = s.match(/`+/g) || [];
  const fence = '`'.repeat(Math.max(...runs.map((r) => r.length)) + 1);
  const pad = s.startsWith('`') || s.endsWith('`') ? ' ' : '';
  return `${fence}${pad}${s}${pad}${fence}`;
}

/**
 * Format an array of findings as a markdown checklist suitable for
 * pasting into Slack, Linear, GitHub Issues, Notion, Cursor chat, etc.
 *
 * @param {object} opts
 * @param {Array} opts.findings - { severity, module, file, line, message }
 * @param {number} [opts.totalCount] - if filtering, the unfiltered total
 * @param {string} [opts.repoUrl] - optional repo header line
 * @param {string} [opts.title] - optional override for the markdown H1
 * @returns {string} markdown ready to clipboard.writeText()
 */
function formatFindingsAsMarkdown(opts) {
  const {
    findings,
    totalCount = null,
    repoUrl = null,
    title = null,
  } = opts || {};

  if (!Array.isArray(findings) || findings.length === 0) return '';
  const valid = findings.filter(Boolean);
  if (valid.length === 0) return '';

  const lines = [];
  const headerCount =
    typeof totalCount === 'number' && Number.isFinite(totalCount) && totalCount > valid.length
      ? `${valid.length} of ${totalCount}`
      : `${valid.length}`;
  const cleanTitle = title ? singleLine(title) : '';
  lines.push(cleanTitle ? `# ${cleanTitle}` : `# GateTest findings — ${headerCount}`);
  const cleanRepo = repoUrl ? singleLine(repoUrl) : '';
  if (cleanRepo) lines.push(`Repo: ${cleanRepo}`);
  lines.push('');

  for (const f of valid) {
    const sev = singleLine(f.severity || 'finding').toUpperCase() || 'FINDING';
    const cleanMod = singleLine(f.module);
    const mod = cleanMod ? inlineCode(cleanMod) : '`unknown`';
    const cleanFile = singleLine(f.file);
    const where = cleanFile
      ? ` ${inlineCode(`${cleanFile}${f.line ? ':' + f.line : ''}`)}`
      : '';
    const msg = singleLine(f.message);
    lines.push(`- [ ] **${sev}** ${mod}${where} — ${msg}`);
  }
  return lines.join('\n');
}

/**
 * Format a single finding as a one-liner for in-row copy. Keeps the
 * shape consistent across panels.
 */
function formatFindingAsLine(f) {
  if (!f) return '';
  const sev = singleLine(f.severity || 'finding').toUpperCase() || 'FINDING';
  const mod = singleLine(f.module) || 'unknown';
  const cleanFile = singleLine(f.file);
  const where = cleanFile ? ` ${cleanFile}${f.line ? ':' + f.line : ''}` : '';
  const msg = singleLine(f.message);
  return `[${sev}] ${mod}${where} — ${msg}`;
}

/**
 * Format a scan-terminal log array as a copyable transcript.
 *
 * @param {object} opts
 * @param {Array} opts.logs - { type, message } entries
 * @param {string} [opts.command] - optional first-line command echo
 * @param {Function} [opts.prefixFor] - inject (type) → string mapper;
 *   defaults to the same prefix scheme LiveScanTerminal uses inline.
 */
function formatScanTranscript(opts) {
  const { logs, command = null, prefixFor } = opts || {};
  if (!Array.isArray(logs) || logs.length === 0) return '';
  const valid = logs.filter(Boolean);
  if (valid.length === 0) return '';
  const resolvePrefix = typeof prefixFor === 'function' ? prefixFor : defaultPrefixFor;
  const lines = [];
  const cleanCommand = command ? singleLine(command) : '';
  if (cleanCommand) lines.push(`# ${cleanCommand}`, '');
  for (const l of valid) {
    const rawMsg = String(l.message ?? '');
    const prefix = String(resolvePrefix(l.type) ?? '');
    const leadMatch = rawMsg.match(/^(?:\r?\n)+/);
    if (leadMatch) {
      lines.push('', `${prefix}${rawMsg.slice(leadMatch[0].length)}`);
    } else {
      lines.push(`${prefix}${rawMsg}`);
    }
  }
  return lines.join('\n');
}

function defaultPrefixFor(type) {
  switch (type) {
    case 'error': return 'ERROR  ';
    case 'warn':
    case 'warning': return 'WARN   ';
    case 'success': return 'OK     ';
    case 'progress': return 'INFO   ';
    case 'cmd': return '$ ';
    default: return '       ';
  }
}

module.exports = {
  formatFindingsAsMarkdown,
  formatFindingAsLine,
  formatScanTranscript,
  defaultPrefixFor,
};
