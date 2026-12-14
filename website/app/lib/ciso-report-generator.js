'use strict';

/**
 * CISO-ready security report generator (Markdown + print-to-PDF HTML).
 * Static compliance mappings from compliance-mappings.js (OWASP Top 10 2021 +
 * CIS Controls v8; no SOC 2 section). Optional AI callback writes only the
 * 3-paragraph executive narrative.
 */

const MAX_FINDINGS_FOR_NARRATIVE = 25;

const { getComplianceMapping, OWASP_TOP10, CIS_CONTROLS, MODULE_COMPLIANCE } = require('./compliance-mappings');
const { SITE_URL } = require('./site-url');
const { withRef } = require('./attribution');
const { wrapRepoText: wrapUntrusted, withPreamble, safePath } = require('./fix-path-screening');

const OWASP_MAPPING = Object.fromEntries(Object.entries(MODULE_COMPLIANCE).map(([k, v]) => [k, [...v.owasp]]));
const CIS_MAPPING = Object.fromEntries(Object.entries(MODULE_COMPLIANCE).map(([k, v]) => [k, [...v.cis]]));

function classifySeverity(finding) {
  const sev = (finding.severity || finding.level || '').toLowerCase();
  if (sev === 'critical') return 'Critical';
  if (sev === 'error' || sev === 'high') return 'High';
  if (sev === 'warning' || sev === 'medium') return 'Medium';
  return 'Low';
}

const severityEmoji = (severity) => ({ Critical: '🔴', High: '🟠', Medium: '🟡', Low: '🟢' }[severity] || '⚪');

function countBySeverity(findings) {
  const counts = { Critical: 0, High: 0, Medium: 0, Low: 0 };
  for (const f of findings) counts[classifySeverity(f)] = (counts[classifySeverity(f)] || 0) + 1;
  return counts;
}

function computeRiskLevel(counts, withEmoji = false) {
  const [emoji, label] = counts.Critical > 0 ? ['🔴', 'CRITICAL']
    : counts.High > 5 ? ['🟠', 'HIGH']
    : counts.High > 0 ? ['🟠', 'ELEVATED']
    : counts.Medium > 10 ? ['🟡', 'MODERATE']
    : ['🟢', 'LOW'];
  return withEmoji ? `${emoji} ${label}` : label;
}

function buildComplianceGaps(findings) {
  const owaspHits = {};
  const cisHits = {};
  for (const f of findings) {
    const mapping = getComplianceMapping(f.module || f.ruleId || '');
    for (const cat of mapping.owasp) owaspHits[cat] = (owaspHits[cat] || 0) + 1;
    for (const ctrl of mapping.cis) cisHits[ctrl] = (cisHits[ctrl] || 0) + 1;
  }
  const toRows = (hits, titles) => Object.entries(hits)
    .sort(([, a], [, b]) => b - a)
    .map(([control, findingCount]) => ({ control, findingCount, title: titles[control] || control }));
  return { owasp: toRows(owaspHits, OWASP_TOP10), cis: toRows(cisHits, CIS_CONTROLS) };
}

function buildNarrativePrompt({ hostName, scanDate, findings, chains }) {
  const topFindings = findings
    .slice(0, MAX_FINDINGS_FOR_NARRATIVE)
    .map((f) => `- [${classifySeverity(f)}] ${f.module || f.ruleId || 'unknown'}: ${f.detail || f.message || ''}`)
    .join('\n');
  const chainSummary = chains && chains.length > 0
    ? chains.map((c) => `- ${c.severity || 'HIGH'}: ${c.impact || c.description || ''}`).slice(0, 5).join('\n')
    : 'No attack chains identified.';

  return withPreamble(`You are a CISO writing an executive security summary for a board presentation.

TARGET (data):
${wrapUntrusted('target', safePath(hostName))}
SCAN DATE: ${scanDate}

TOP SECURITY FINDINGS (data):
${wrapUntrusted('findings', topFindings)}

ATTACK CHAIN CORRELATIONS (data):
${wrapUntrusted('chains', chainSummary)}

Write EXACTLY three paragraphs for the board:

PARAGRAPH 1 — SECURITY POSTURE (2-3 sentences):
State the overall security posture in plain language. What is the risk level? Is the organization in a strong or weak position? What is the single most important thing a board member should know?

PARAGRAPH 2 — KEY RISKS (2-3 sentences):
Name the top 2-3 concrete risks and their potential business impact (data breach, compliance failure, service outage, financial loss). Be specific but avoid technical jargon.

PARAGRAPH 3 — BOARD ACTION (2-3 sentences):
What does the board need to decide or authorize? Frame as business decisions, not engineering tasks. Include a timeline.

Do not use bullet points. Write in professional executive prose. Do not mention GateTest by name. Do not include headers or labels.`);
}

function buildRoadmap(findings) {
  const bySev = (sev) => findings.filter((f) => classifySeverity(f) === sev);
  const toItems = (list, start, end, sev) => list.slice(start, end).map((f) => ({
    finding: f.detail || f.message || `${sev} finding`, severity: sev, module: f.module || '',
  }));
  const [critical, high, medium, low] = ['Critical', 'High', 'Medium', 'Low'].map(bySev);
  return {
    thirtyDays: [...toItems(critical, 0, 5, 'Critical'), ...toItems(high, 0, 3, 'High')],
    sixtyDays: [...toItems(high, 3, 8, 'High'), ...toItems(medium, 0, 5, 'Medium')],
    ninetyDays: [...toItems(medium, 5, 10, 'Medium'), ...toItems(low, 0, 5, 'Low')],
  };
}

function renderComplianceTable(heading, intro, colLabel, entries, prefix = '') {
  return [
    `## ${heading}`, '', intro, '',
    `| ${colLabel} | Title | Findings |`, '|---|---|---|',
    ...(entries.length > 0 ? entries.map((e) => `| ${prefix}${e.control} | ${e.title} | ${e.findingCount} |`) : ['| — | No mapped findings | 0 |']),
    '', '---', '',
  ];
}

const ROADMAP_SPRINTS = [
  ['thirtyDays', '30-Day Sprint (Critical & High Priority)', '_No critical or high findings — strong security posture._'],
  ['sixtyDays', '60-Day Sprint (High & Medium Priority)', '_No medium findings in this window._'],
  ['ninetyDays', '90-Day Sprint (Medium & Low Priority)', '_No additional findings in this window._'],
];

function renderReport({ hostName, scanDate, tier, narrative, findings, chains, complianceGaps, roadmap }) {
  const counts = countBySeverity(findings);
  const lines = [
    '# Security Assessment Report', '',
    '> **CONFIDENTIAL — FOR BOARD AND EXECUTIVE USE ONLY**', '',
    '| | |', '|---|---|',
    `| **Target** | ${hostName} |`,
    `| **Assessment Date** | ${scanDate} |`,
    `| **Assessment Tier** | ${tier || 'Forensic'} |`,
    `| **Overall Risk** | ${computeRiskLevel(counts, true)} |`,
    `| **Total Findings** | ${findings.length} |`, '', '---', '',
    '## Executive Summary', '', narrative || '_Executive narrative not available._', '', '---', '',
    '## Security Posture Scorecard', '',
    '| Severity | Count | Description |', '|---|---|---|',
    `| 🔴 Critical | ${counts.Critical} | Requires immediate board attention |`,
    `| 🟠 High | ${counts.High} | Address within 30 days |`,
    `| 🟡 Medium | ${counts.Medium} | Address within 60–90 days |`,
    `| 🟢 Low | ${counts.Low} | Address in next planning cycle |`, '', '---', '',
    ...renderComplianceTable('OWASP Top 10 2021 Coverage', '_OWASP Top 10 is the globally recognized standard for web application security risk._', 'OWASP Category', complianceGaps.owasp),
    ...renderComplianceTable('CIS Controls v8', '_CIS Controls are internationally recognized best practices for cyber defense._', 'Control', complianceGaps.cis, 'CIS '),
  ];

  if (chains && chains.length > 0) {
    lines.push('## Attack Chain Analysis', '', '_The following finding combinations represent compounded risk beyond individual issues._', '');
    for (const chain of chains.slice(0, 5)) {
      const sev = chain.severity || 'HIGH';
      lines.push(
        `### ${severityEmoji(sev)} ${sev} — ${chain.impact || chain.description || 'Attack chain'}`, '',
        chain.impact ? `**Impact:** ${chain.impact}` : '',
        chain.fixOrder ? `**Fix Order:** ${chain.fixOrder}` : '', '',
      );
    }
    lines.push('---', '');
  }

  lines.push('## Remediation Roadmap');
  for (const [key, title, emptyMsg] of ROADMAP_SPRINTS) {
    lines.push('', `### ${title}`, '');
    if (roadmap[key].length > 0) {
      for (const item of roadmap[key]) {
        lines.push(`- ${severityEmoji(item.severity)} **[${item.severity}]** \`${item.module}\`: ${item.finding.slice(0, 120)}`);
      }
    } else {
      lines.push(emptyMsg);
    }
  }

  lines.push(
    '', '---', '',
    '## Appendix: Full Finding Inventory', '',
    '| # | Severity | Module | Finding |', '|---|---|---|---|',
    ...findings.slice(0, 100).map((f, i) => {
      const sev = classifySeverity(f);
      return `| ${i + 1} | ${severityEmoji(sev)} ${sev} | \`${f.module || f.ruleId || ''}\` | ${(f.detail || f.message || '').slice(0, 150)} |`;
    }),
    ...(findings.length > 100 ? [`| … | | | _${findings.length - 100} additional findings omitted_ |`] : []),
    '', '---', '',
    `*Report generated by GateTest Forensic — [gatetest.io](${withRef(SITE_URL, 'report')})*`,
    '*Classification: CONFIDENTIAL*',
  );
  return lines.filter((l) => l !== null && l !== undefined).join('\n');
}

const PRINT_STYLE = [
  'body { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif; line-height: 1.55; color: #1a1a1a; max-width: 900px; margin: 2rem auto; padding: 0 2rem; }',
  'h1 { font-size: 2rem; border-bottom: 2px solid #333; padding-bottom: 0.5rem; }',
  'h2 { font-size: 1.4rem; margin-top: 2.5rem; color: #1a1a1a; border-bottom: 1px solid #ccc; padding-bottom: 0.25rem; }',
  'h3 { font-size: 1.1rem; margin-top: 1.75rem; }',
  'blockquote { border-left: 4px solid #888; padding: 0.5rem 1rem; background: #f4f4f4; color: #333; margin: 1rem 0; font-weight: 600; }',
  'table { border-collapse: collapse; width: 100%; margin: 1rem 0; font-size: 0.95rem; }',
  'th, td { border: 1px solid #ccc; padding: 0.5rem 0.75rem; text-align: left; vertical-align: top; }',
  'th { background: #f0f0f0; }',
  'code { background: #f4f4f4; padding: 0.1rem 0.3rem; border-radius: 3px; font-family: SFMono-Regular, Menlo, Monaco, Consolas, "Liberation Mono", "Courier New", monospace; font-size: 0.9em; }',
  'hr { border: none; border-top: 1px solid #ccc; margin: 2rem 0; }',
  'ul { padding-left: 1.5rem; } li { margin: 0.25rem 0; }',
  '@media print { body { margin: 0; padding: 1rem; max-width: none; } h2 { page-break-before: auto; } table { page-break-inside: avoid; } }',
].join('\n    ');

function renderHtmlReport(markdown, hostName = 'Security Assessment') {
  const escape = (s) => String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const inline = (s) => escape(s)
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*]+)\*/g, '$1<em>$2</em>');

  const lines = String(markdown || '').split('\n');
  const out = [];
  for (let i = 0; i < lines.length; ) {
    const line = lines[i];
    if (/^---+\s*$/.test(line)) { out.push('<hr/>'); i++; continue; }
    const h = line.match(/^(#{1,6})\s+(.*)$/);
    if (h) { out.push(`<h${h[1].length}>${inline(h[2])}</h${h[1].length}>`); i++; continue; }
    if (/^>\s+/.test(line)) {
      const block = [];
      while (i < lines.length && /^>\s?/.test(lines[i])) block.push(lines[i++].replace(/^>\s?/, ''));
      out.push(`<blockquote>${inline(block.join(' '))}</blockquote>`);
      continue;
    }
    if (line.startsWith('|') && i + 1 < lines.length && /^\|[\s\-|:]+\|$/.test(lines[i + 1].trim())) {
      const cells = (row) => row.split('|').slice(1, -1).map((c) => c.trim());
      const thead = cells(line).map((c) => `<th>${inline(c)}</th>`).join('');
      i += 2;
      const rows = [];
      while (i < lines.length && lines[i].startsWith('|')) rows.push(cells(lines[i++]));
      const tbody = rows.map((r) => `<tr>${r.map((c) => `<td>${inline(c)}</td>`).join('')}</tr>`).join('');
      out.push(`<table><thead><tr>${thead}</tr></thead><tbody>${tbody}</tbody></table>`);
      continue;
    }
    if (/^-\s+/.test(line)) {
      const items = [];
      while (i < lines.length && /^-\s+/.test(lines[i])) items.push(lines[i++].replace(/^-\s+/, ''));
      out.push(`<ul>${items.map((it) => `<li>${inline(it)}</li>`).join('')}</ul>`);
      continue;
    }
    if (line.trim() === '') { i++; continue; }
    const para = [];
    while (i < lines.length && lines[i].trim() !== '' && !/^(#{1,6}\s|---+\s*$|\||-\s+|>\s+)/.test(lines[i])) para.push(lines[i++]);
    if (para.length > 0) out.push(`<p>${inline(para.join(' '))}</p>`);
  }

  return `<!DOCTYPE html>\n<html lang="en">\n<head>\n  <meta charset="UTF-8" />\n  <title>${escape(`Security Assessment — ${hostName}`)}</title>\n  <style>\n    ${PRINT_STYLE}\n  </style>\n</head>\n<body>\n${out.join('\n')}\n</body>\n</html>`;
}

async function generateCisoReport({ findings = [], chains = [], hostName = 'Unknown', scanDate, tier = 'Forensic', askClaude }) {
  const date = scanDate || new Date().toISOString().slice(0, 10);
  const complianceGaps = buildComplianceGaps(findings);
  const roadmap = buildRoadmap(findings);
  const counts = countBySeverity(findings);

  let narrative = null;
  if (typeof askClaude === 'function') {
    try {
      const raw = await askClaude(buildNarrativePrompt({ hostName, scanDate: date, findings, chains }));
      narrative = raw ? raw.trim() : null;
    } catch { /* error-ok — narrative failure is non-blocking — report ships without it */ }
  }

  const markdown = renderReport({ hostName, scanDate: date, tier, narrative, findings, chains, complianceGaps, roadmap });
  const html = renderHtmlReport(markdown, hostName);
  const riskLevel = computeRiskLevel(counts, false);
  const summary = `CISO report generated for ${hostName}: ${findings.length} findings (${counts.Critical} critical, ${counts.High} high, ${counts.Medium} medium, ${counts.Low} low). Risk level: ${riskLevel}. Compliance gaps: ${complianceGaps.owasp.length} OWASP, ${complianceGaps.cis.length} CIS.`;

  return {
    markdown, html, summary, complianceGaps, riskLevel, counts,
    sections: ['cover', 'executiveSummary', 'scorecard', 'owasp', 'cis', 'attackChains', 'roadmap', 'appendix'],
  };
}

const cisoReportPath = (scanDate) => `gatetest-reports/ciso-board-report-${scanDate || new Date().toISOString().slice(0, 10)}.md`;

module.exports = {
  generateCisoReport,
  buildComplianceGaps,
  buildNarrativePrompt,
  buildRoadmap,
  renderReport,
  renderHtmlReport,
  cisoReportPath,
  classifySeverity,
  OWASP_MAPPING,
  CIS_MAPPING,
  OWASP_TOP10,
  CIS_CONTROLS,
  MAX_FINDINGS_FOR_NARRATIVE,
};
