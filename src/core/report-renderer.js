'use strict';

/**
 * Dual-Audience Progressive-Disclosure Report Renderer (`report-renderer.js`).
 *
 * Consumes ONE canonical GateTest / `sovereign-gate` JSON report object and
 * renders deterministically into Markdown, self-contained zero-egress HTML,
 * structured JSON, and schema-verified OASIS SARIF 2.1.0.
 */

const { buildSovereignSarif } = require('./sovereign-sarif');
const { validateSarif210 } = require('./sarif-validator');
const { isSoc2Framework, excludeSoc2, buildRollup, splitRollups } = require('./pack-rollup');

const SUPPORTED_FORMATS = new Set(['md', 'html', 'json', 'sarif']);
const SUPPORTED_AUDIENCES = new Set(['plain-english', 'auditor', 'dual']);
const CSP_CONTENT = "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'";
const SAFE_CLI_TOKEN_RE = /^[A-Za-z0-9_./:-]+$/;

const PLAIN_IMPACT_CATALOG = [
  [
    (id) => id === 'taint:sql-query' || id === 'wp-php:wpdb-sqli' || id.includes('sqli') || id.includes('sql-injection'),
    'Database query accepts unvalidated input',
    'An attacker could read, alter, or delete customer records stored in the database.',
    'Replace string-built SQL with parameterized placeholders and bound query values.',
  ],
  [
    (id) => id.startsWith('tenant:') || id.includes('tenant-filter') || id.includes('tenant-isolation'),
    'Multi-tenant query missing customer isolation filter',
    'Data belonging to one customer organization could be exposed or modified by another.',
    'Add an explicit tenant identifier filter to every query before returning or mutating rows.',
  ],
  [
    (id) => id.startsWith('wp-php:') && (id.includes('ajax') || id.includes('nonce') || id.includes('capability') || id.includes('auth')),
    'Unprotected WordPress state-changing action',
    'Unauthorized visitors could alter site configuration, content, or user accounts.',
    'Verify a valid request nonce and check user capabilities before performing mutations.',
  ],
  [
    (id) => id === 'sql:unsafe-migration-lock' || id.startsWith('sql:'),
    'Database schema migration risks downtime or data loss',
    'Applying this migration can lock live production tables, block traffic, or drop data.',
    'Use lock-safe migrations (concurrent indexes, non-blocking constraints, and staged cleanup).',
  ],
  [
    (id) => id === 'bash-safety:pipe-to-shell',
    'Script executes unverified remote code directly',
    'A tampered remote script could execute arbitrary commands on build or production hosts.',
    'Download artifacts to disk, verify their SHA-256 checksum, and then execute explicitly.',
  ],
  [
    (id) => id === 'bash-safety:unquoted-dangerous-expansion',
    'Unquoted shell variable can alter command targets',
    'Spaces or wildcards in input could delete unintended files or alter automation steps.',
    'Double-quote shell variable expansions (for example, "$TARGET_DIR").',
  ],
  [
    (id) => id.startsWith('sovereign-ci:'),
    'CI workflow lacks supply-chain hardening controls',
    'Unpinned build actions or overly broad token scopes increase pipeline tampering risk.',
    'Pin actions to full commit digests, set minimal permissions, and enforce offline mode.',
  ],
  [
    (id) => id.includes('command-exec') || id.includes('command-injection') || id.includes('code-eval') || id.includes('unsafe-eval'),
    'Untrusted input reaches system command or code execution',
    'An attacker could execute arbitrary programs on the server and compromise the host.',
    'Avoid shell or dynamic evaluation; invoke fixed executables with allowlisted argument arrays.',
  ],
  [
    (id) => id.includes('path-traversal'),
    'Input controls file path without directory boundary checks',
    'Unauthorized callers could read sensitive configuration files or overwrite files outside scope.',
    'Resolve the canonical realpath and verify it stays strictly within the allowed root folder.',
  ],
  [
    (id) => id.includes('xss') || id.includes('unescaped-output'),
    'Unescaped data rendered into browser output',
    'Malicious scripts could run inside user sessions and hijack authenticated accounts.',
    'Escape dynamic values for the target HTML, attribute, or URL context before rendering.',
  ],
];

const HTML_STYLES = [
  'body{font-family:system-ui,-apple-system,sans-serif;max-width:960px;margin:2rem auto;padding:0 1rem;color:#111827;background:#fff;line-height:1.5}',
  '.badge{display:inline-block;padding:.25rem .75rem;border-radius:999px;font-weight:700;font-size:.875rem;letter-spacing:.03em}',
  '.safe{background:#dcfce7;color:#166534}.blocked{background:#fee2e2;color:#991b1b}',
  '.advisory{background:#fef3c7;color:#92400e}.not-checked{background:#e5e7eb;color:#374151}',
  '.kpis{display:flex;gap:1rem;flex-wrap:wrap;margin:1rem 0}.kpi{border:1px solid #d1d5db;border-radius:6px;padding:.5rem .9rem}',
  '.card{border:1px solid #d1d5db;border-left:4px solid #6b7280;border-radius:6px;padding:.75rem 1rem;margin:.75rem 0}',
  '.card-block{border-left-color:#b91c1c}.card-adv{border-left-color:#b45309}',
  '.tag{font-size:.75rem;text-transform:uppercase;padding:.1rem .4rem;border-radius:4px;background:#f3f4f6}',
  'details{margin-top:1.5rem;border:1px solid #d1d5db;border-radius:6px;padding:.75rem 1rem}summary{cursor:pointer;font-weight:700}',
  'table{width:100%;border-collapse:collapse;margin:1rem 0;font-size:.875rem}th,td{border:1px solid #d1d5db;padding:.4rem .5rem;text-align:left;vertical-align:top}',
  'pre{background:#f3f4f6;padding:.75rem;border-radius:6px;overflow-x:auto}code{font-family:ui-monospace,monospace;font-size:.85em}',
  '.meta{display:grid;grid-template-columns:max-content 1fr;gap:.35rem 1rem}.muted{color:#4b5563}',
].join('');

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const escapeMdCell = (v) => String(v === null || v === undefined ? '' : v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|');

function shellQuoteSafe(value) {
  const str = String(value === null || value === undefined ? '' : value);
  return str.length > 0 && SAFE_CLI_TOKEN_RE.test(str) ? str : `'${str.replace(/'/g, "'\\''")}'`;
}

function isBlockingFinding(f) {
  if (!f || typeof f !== 'object') return false;
  const effect = f.decision && f.decision.effect;
  return effect === 'block' || f.standing === 'blocking' || f.severity === 'error';
}

function decodeAttestationPayload(attestation) {
  if (!attestation || typeof attestation !== 'object' || typeof attestation.payload !== 'string') return null;
  try {
    const parsed = JSON.parse(Buffer.from(attestation.payload, 'base64').toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch (err) {
    return { decodeError: err && err.message ? err.message : 'invalid base64 payload' };
  }
}

function normalizeNotCheckedEntry(item) {
  if (typeof item === 'string') return { path: item, reason: 'not checked' };
  if (!item || typeof item !== 'object') return { path: '.', reason: 'not checked' };
  return { path: String(item.path || item.file || '.'), reason: String(item.reason || 'not checked') };
}

function resolveState(rawVerdict, blockingCount, advisoryCount, notCheckedCount) {
  if (rawVerdict === 'BLOCKED' || blockingCount > 0) return { badge: 'BLOCKED', canonicalVerdict: 'BLOCKED' };
  if (rawVerdict === 'NOT_CHECKED' || rawVerdict === 'NOT CHECKED' || notCheckedCount > 0) {
    return { badge: 'NOT CHECKED', canonicalVerdict: 'NOT_CHECKED' };
  }
  if (rawVerdict === 'ADVISORY' || advisoryCount > 0) return { badge: 'ADVISORY', canonicalVerdict: 'ADVISORY' };
  if (rawVerdict === 'PASSED') return { badge: 'SAFE', canonicalVerdict: 'PASSED' };
  return { badge: 'NOT CHECKED', canonicalVerdict: 'NOT_CHECKED' };
}

function normalizeGateReport(gateReport) {
  const raw = gateReport && typeof gateReport === 'object' ? gateReport : {};
  const summary = raw.summary && typeof raw.summary === 'object' ? raw.summary : {};
  const findings = Array.isArray(raw.findings) ? raw.findings.filter((f) => f && typeof f === 'object') : [];
  const notChecked = Array.isArray(raw.notChecked) ? raw.notChecked.map(normalizeNotCheckedEntry) : [];
  const rollups = Array.isArray(raw.rollups) ? raw.rollups.filter((r) => r && typeof r === 'object') : [];
  const blockingFindings = findings.filter(isBlockingFinding);
  const advisoryFindings = findings.filter((f) => !isBlockingFinding(f));
  const blockingCount = Math.max(blockingFindings.length, Number(summary.blockingCount) || 0);
  const advisoryCount = Math.max(advisoryFindings.length, Number(summary.advisoryCount) || 0);
  const notCheckedCount = Math.max(notChecked.length, Number(summary.notCheckedCount) || 0);
  const filesScanned = Number(summary.filesScanned) || 0;
  const { badge, canonicalVerdict } = resolveState(
    String(raw.verdict || '').toUpperCase().trim(), blockingCount, advisoryCount, notCheckedCount,
  );

  const attestation = raw.attestation && typeof raw.attestation === 'object' ? raw.attestation : null;
  const decoded = decodeAttestationPayload(attestation);
  const predicate = decoded && !decoded.decodeError && decoded.predicate && typeof decoded.predicate === 'object'
    ? decoded.predicate : null;
  const sigs = attestation && Array.isArray(attestation.signatures) ? attestation.signatures : [];
  const keyId = (sigs[0] && sigs[0].keyid) || (attestation && (attestation.keyid || attestation.keyId)) || null;
  const bomDigests = predicate && predicate.bomDigests && typeof predicate.bomDigests === 'object'
    ? predicate.bomDigests : null;
  const aibomSummary = raw.aibomSummary && typeof raw.aibomSummary === 'object' ? raw.aibomSummary : null;
  const bomComponents = aibomSummary && typeof aibomSummary.totalComponents === 'number'
    ? aibomSummary.totalComponents
    : (bomDigests && typeof bomDigests.aibomComponents === 'number' ? bomDigests.aibomComponents : null);
  const bomSha256 = (aibomSummary && aibomSummary.sha256) || (bomDigests && bomDigests.aibomSha256) || raw.aibomDigest || null;
  const context = predicate && predicate.context && typeof predicate.context === 'object' ? predicate.context : {};
  const artifacts = raw.artifacts && typeof raw.artifacts === 'object' ? raw.artifacts : {};
  const verifyVerdict = canonicalVerdict === 'ADVISORY' ? 'PASSED' : canonicalVerdict;
  const cmdParts = [
    'gatetest-sovereign verify-attestation',
    `--file ${shellQuoteSafe(artifacts.attestation || 'attestation.dsse.json')}`,
    '--trust-bundle trust-bundle.json',
  ];
  if (context.commitSha) cmdParts.push(`--commit ${shellQuoteSafe(context.commitSha)}`);
  cmdParts.push(`--verdict ${shellQuoteSafe(verifyVerdict)}`);

  return {
    badge, canonicalVerdict, filesScanned,
    totalFindings: Math.max(findings.length, Number(summary.totalFindings) || 0),
    blockingCount, advisoryCount, notCheckedCount,
    findings, rollups, notChecked, aibomSummary, bomComponents, bomSha256, artifacts,
    attestation: {
      present: Boolean(attestation), keyId,
      payloadType: (attestation && attestation.payloadType) || 'application/vnd.in-toto+json',
      statementType: (decoded && decoded._type) || 'in-toto Statement v1',
      repo: context.repo || null, commitSha: context.commitSha || null,
      verifyCommand: cmdParts.join(' '),
    },
  };
}

function describePlainEnglishImpact(finding) {
  const ruleId = String(finding.ruleId || finding.rule || 'policy-check');
  const hit = PLAIN_IMPACT_CATALOG.find(([matcher]) => matcher(ruleId.toLowerCase()));
  const remediation = finding.suggestion
    ? String(finding.suggestion)
    : (hit ? hit[3] : 'Update the highlighted code to follow the verified policy pattern before merging.');
  return hit
    ? { title: hit[1], impact: hit[2], remediation }
    : {
      title: `Policy check flagged (${ruleId})`,
      impact: 'A verified policy check detected a potential security, reliability, or compliance risk.',
      remediation,
    };
}

function badgeHeadline(m) {
  if (m.badge === 'SAFE') return `All ${m.filesScanned} scanned file(s) passed verified checks with 0 blocking issues and 0 unchecked paths.`;
  if (m.badge === 'BLOCKED') return `Merge blocked: ${m.blockingCount} verified high-confidence issue(s) require fixes before release.`;
  if (m.badge === 'ADVISORY') return `Advisory review: 0 blocking issues found, with ${m.advisoryCount} advisory item(s) to review.`;
  return `Incomplete verification: ${m.notCheckedCount} path(s) or check(s) could not be verified.`;
}

function renderPlainEnglishMarkdown(gateReport) {
  const m = normalizeGateReport(gateReport);
  const lines = [
    `# Verification Summary — ${m.badge}`, '',
    `**Status:** \`${m.badge}\` — ${badgeHeadline(m)}`, '',
    `- **Files Checked:** ${m.filesScanned}`,
    `- **Blocking Issues:** ${m.blockingCount}`,
    `- **Advisory Notes:** ${m.advisoryCount}`,
    `- **Unchecked Paths:** ${m.notCheckedCount}`, '',
  ];
  if (m.findings.length === 0) {
    lines.push('## Findings', '', 'No policy findings were reported on the scanned files.', '');
  } else {
    lines.push('## What Needs Attention', '');
    m.findings.forEach((f, idx) => {
      const info = describePlainEnglishImpact(f);
      const loc = `${f.file || '(unknown)'}:${Number(f.line) || 1}`;
      lines.push(
        `### ${idx + 1}. [${isBlockingFinding(f) ? 'Blocking' : 'Advisory'}] ${info.title}`,
        `- **Where:** \`${loc}\``,
        `- **Business Impact:** ${info.impact}`,
        `- **How to Fix:** ${info.remediation}`, '',
      );
    });
  }
  lines.push('## Coverage Honesty', '');
  if (m.notChecked.length === 0 && m.notCheckedCount === 0) {
    lines.push('All targeted files were checked (0 paths skipped or unreadable).', '');
  } else {
    lines.push('Some paths could not be verified and are explicitly reported as `NOT CHECKED`:', '');
    for (const nc of m.notChecked) lines.push(`- \`${nc.path}\` — ${nc.reason}`);
    if (m.notChecked.length === 0 && m.notCheckedCount > 0) {
      lines.push(`- ${m.notCheckedCount} unchecked item(s) recorded in summary metadata.`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

function renderAuditorMarkdown(gateReport) {
  const m = normalizeGateReport(gateReport);
  const lines = [
    '# Engineer & Auditor Verification Evidence', '',
    `- **Canonical Verdict:** \`${m.canonicalVerdict}\``,
    `- **Display State:** \`${m.badge}\``,
    `- **Files Scanned:** ${m.filesScanned}`,
    `- **Findings:** ${m.totalFindings} (${m.blockingCount} blocking, ${m.advisoryCount} advisory)`,
    `- **Not Checked:** ${m.notCheckedCount}`, '',
    '## Finding Evidence', '',
  ];
  if (m.findings.length === 0) {
    lines.push('No findings recorded.', '');
  } else {
    lines.push('| Location | Rule ID | Prover | Standing Basis | Effect | Message |', '| --- | --- | --- | --- | --- | --- |');
    for (const f of m.findings) {
      const loc = `${f.file || '(unknown)'}:${Number(f.line) || 1}`;
      const basis = (f.decision && f.decision.basis) || 'unrecorded';
      const effect = (f.decision && f.decision.effect) || (isBlockingFinding(f) ? 'block' : 'warn');
      lines.push(
        `| \`${escapeMdCell(loc)}\` | \`${escapeMdCell(f.ruleId || f.rule || 'unknown')}\` `
        + `| \`${escapeMdCell(f.prover || 'sovereign-prover')}\` | \`${escapeMdCell(basis)}\` `
        + `| \`${escapeMdCell(effect)}\` | ${escapeMdCell(f.message || '')} |`,
      );
    }
    lines.push('');
  }
  lines.push('## Supply-Chain BOM & Cryptographic Attestation', '');
  lines.push(`- **CycloneDX 1.6 BOM Components:** ${m.bomComponents !== null ? m.bomComponents : 'not-recorded'}`);
  if (m.aibomSummary) {
    lines.push(
      `- **AIBOM Breakdown:** ${m.aibomSummary.aiPackages || 0} packages, ${m.aibomSummary.modelReferences || 0} model references, `
      + `${m.aibomSummary.mcpServers || 0} MCP servers, ${m.aibomSummary.agentInstructions || 0} instruction files`,
    );
  }
  lines.push(
    `- **CycloneDX 1.6 BOM SHA-256:** \`${m.bomSha256 || 'not-recorded'}\``,
    `- **Attestation Format:** DSSE v1 (\`${m.attestation.payloadType}\`) + in-toto Statement v1`,
    `- **Signing Key ID (\`keyId\`):** \`${m.attestation.keyId || 'unsigned'}\``,
  );
  if (m.attestation.repo) lines.push(`- **Attested Repository:** \`${m.attestation.repo}\``);
  if (m.attestation.commitSha) lines.push(`- **Attested Commit:** \`${m.attestation.commitSha}\``);
  lines.push('', '### Offline Verification Command', '', '```bash', m.attestation.verifyCommand, '```', '');
  if (m.rollups.length > 0) {
    lines.push('## Run-level Roll-ups (advisory, no file location)', '');
    for (const r of m.rollups) lines.push(`- \`${r.ruleId}\`: ${r.message}`);
    lines.push('');
  }
  if (m.notChecked.length > 0) {
    lines.push('## Unchecked Paths (`NOT CHECKED`)', '');
    for (const nc of m.notChecked) lines.push(`- \`${nc.path}\`: ${nc.reason}`);
    lines.push('');
  }
  lines.push(...renderDdSections(gateReport));
  return lines.join('\n');
}

// Due-diligence packs add read-coverage counts and a fixed-table remediation ESTIMATE; both are labelled as such.
function renderDdSections(g) {
  const out = [];
  const c = g && g.coverage;
  if (c && typeof c === 'object') {
    out.push('## Read Coverage', '', `- **Coverage:** ${c.complete ? 'full' : 'PARTIAL'} (${c.note})`,
      `- **Code files read:** ${c.codeFilesRead}; **not read:** ${c.codeFilesNotRead}; **read but not analysable:** ${c.codeFilesNotAnalysable}`,
      `- **SBOM components:** ${c.sbomComponents}`, '');
  }
  const e = g && g.remediationEstimate;
  if (e && e.estimate === true && Array.isArray(e.byClass)) {
    out.push('## Remediation Effort (ESTIMATE)', '', `${e.caveat}`, '', `- **Total:** ${e.totalHours} engineer-hours (table ${e.tableVersion})`);
    for (const r of e.byClass) out.push(`- \`${r.class}\`: ${r.count} x ${r.hoursEach} h = ${r.hours} h`);
    out.push('');
  }
  return out;
}

function renderHtmlReport(gateReport, options = {}) {
  const audience = options.audience || 'dual';
  if (!SUPPORTED_AUDIENCES.has(audience)) {
    throw new RangeError(`Unsupported audience "${audience}" (expected plain-english|auditor|dual)`);
  }
  const m = normalizeGateReport(gateReport);
  const badgeCls = m.badge === 'SAFE' ? 'safe' : (m.badge === 'BLOCKED' ? 'blocked' : (m.badge === 'ADVISORY' ? 'advisory' : 'not-checked'));
  const plainCards = m.findings.length === 0
    ? '<p class="muted">No policy findings were reported on the scanned files.</p>'
    : m.findings.map((f, idx) => {
      const info = describePlainEnglishImpact(f);
      const blocking = isBlockingFinding(f);
      const loc = `${f.file || '(unknown)'}:${Number(f.line) || 1}`;
      return `<article class="card ${blocking ? 'card-block' : 'card-adv'}">`
        + `<h3>${idx + 1}. <span class="tag">${blocking ? 'Blocking' : 'Advisory'}</span> ${escapeHtml(info.title)}</h3>`
        + `<p><strong>Location:</strong> <code>${escapeHtml(loc)}</code></p>`
        + `<p><strong>Business Impact:</strong> ${escapeHtml(info.impact)}</p>`
        + `<p><strong>Recommended Fix:</strong> ${escapeHtml(info.remediation)}</p></article>`;
    }).join('\n');
  const coverageHtml = m.notChecked.length === 0 && m.notCheckedCount === 0
    ? '<p class="muted">All targeted files were checked (0 unchecked paths).</p>'
    : `<p>Verification coverage is incomplete. The following paths are <strong>NOT CHECKED</strong>:</p><ul>${
      m.notChecked.map((nc) => `<li><code>${escapeHtml(nc.path)}</code> &mdash; ${escapeHtml(nc.reason)}</li>`).join('')
    }</ul>`;
  const rows = m.findings.length === 0
    ? '<tr><td colspan="6">No findings recorded.</td></tr>'
    : m.findings.map((f) => {
      const loc = `${f.file || '(unknown)'}:${Number(f.line) || 1}`;
      const basis = (f.decision && f.decision.basis) || 'unrecorded';
      const effect = (f.decision && f.decision.effect) || (isBlockingFinding(f) ? 'block' : 'warn');
      return `<tr><td><code>${escapeHtml(loc)}</code></td><td><code>${escapeHtml(f.ruleId || f.rule || 'unknown')}</code></td>`
        + `<td><code>${escapeHtml(f.prover || 'sovereign-prover')}</code></td><td><code>${escapeHtml(basis)}</code></td>`
        + `<td><code>${escapeHtml(effect)}</code></td><td>${escapeHtml(f.message || '')}</td></tr>`;
    }).join('\n');

  const rollupHtml = m.rollups.length === 0 ? ''
    : `<h3>Run-level roll-ups (advisory, no file location)</h3><ul>${m.rollups.map((r) => `<li><code>${escapeHtml(r.ruleId)}</code> &mdash; ${escapeHtml(r.message || '')}</li>`).join('')}</ul>`;
  const plainSection = audience === 'auditor' ? ''
    : `<section aria-label="Plain-English Summary"><h2>Plain-English Summary</h2>${plainCards}<h2>Coverage Honesty</h2>${coverageHtml}</section>`;
  const auditorSection = audience === 'plain-english' ? ''
    : `<details${audience === 'auditor' ? ' open' : ''}><summary>Engineer &amp; Auditor Technical Evidence</summary>`
      + `<table><thead><tr><th>Location</th><th>Rule ID</th><th>Prover</th><th>Standing Basis</th><th>Effect</th><th>Message</th></tr></thead><tbody>${rows}</tbody></table>${rollupHtml}`
      + `<dl class="meta"><dt>Canonical Verdict</dt><dd><code>${escapeHtml(m.canonicalVerdict)}</code></dd>`
      + `<dt>CycloneDX 1.6 BOM Components</dt><dd><code>${escapeHtml(m.bomComponents !== null ? String(m.bomComponents) : 'not-recorded')}</code></dd>`
      + `<dt>CycloneDX 1.6 BOM SHA-256</dt><dd><code>${escapeHtml(m.bomSha256 || 'not-recorded')}</code></dd>`
      + `<dt>Attestation Format</dt><dd>DSSE v1 (<code>${escapeHtml(m.attestation.payloadType)}</code>) + in-toto Statement v1</dd>`
      + `<dt>Signing Key ID (keyId)</dt><dd><code>${escapeHtml(m.attestation.keyId || 'unsigned')}</code></dd></dl>`
      + `<p><strong>Offline Verification Command:</strong></p><pre><code>${escapeHtml(m.attestation.verifyCommand)}</code></pre></details>`;

  return [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${CSP_CONTENT}">`,
    `<title>GateTest Verification Report - ${escapeHtml(m.badge)}</title>`,
    `<style>${HTML_STYLES}</style></head><body>`,
    `<header><span class="badge ${badgeCls}">${escapeHtml(m.badge)}</span><h1>GateTest Sovereign Verification Report</h1>`,
    `<p>${escapeHtml(badgeHeadline(m))}</p>`,
    `<div class="kpis"><div class="kpi"><strong>Files Checked:</strong> ${m.filesScanned}</div>`
    + `<div class="kpi"><strong>Blocking:</strong> ${m.blockingCount}</div>`
    + `<div class="kpi"><strong>Advisory:</strong> ${m.advisoryCount}</div>`
    + `<div class="kpi"><strong>Not Checked:</strong> ${m.notCheckedCount}</div></div></header>`,
    plainSection, auditorSection, '</body></html>', '',
  ].join('\n');
}

function renderSarifReport(gateReport) {
  const sarif = buildSovereignSarif(gateReport);
  const validation = validateSarif210(sarif);
  if (!validation.ok) throw new Error(`Invalid SARIF 2.1.0 report: ${validation.errors.join('; ')}`);
  return sarif;
}

function renderReport(gateReport, options = {}) {
  const format = options.format || 'md';
  const audience = options.audience || 'dual';
  if (!SUPPORTED_FORMATS.has(format)) throw new RangeError(`Unsupported report format "${format}" (expected md|html|json|sarif)`);
  if (!SUPPORTED_AUDIENCES.has(audience)) throw new RangeError(`Unsupported audience "${audience}" (expected plain-english|auditor|dual)`);
  if (format === 'md') {
    if (audience === 'plain-english') return renderPlainEnglishMarkdown(gateReport);
    if (audience === 'auditor') return renderAuditorMarkdown(gateReport);
    return [
      renderPlainEnglishMarkdown(gateReport).trimEnd(), '', '---', '',
      '<details>', '<summary>Engineer &amp; Auditor Technical Evidence</summary>', '',
      renderAuditorMarkdown(gateReport).trimEnd(), '', '</details>', '',
    ].join('\n');
  }
  if (format === 'html') return renderHtmlReport(gateReport, { audience });
  if (format === 'sarif') return `${JSON.stringify(renderSarifReport(gateReport), null, 2)}\n`;
  const m = normalizeGateReport(gateReport);
  return `${JSON.stringify({
    verdict: m.canonicalVerdict, badge: m.badge, audience, headline: badgeHeadline(m),
    summary: {
      filesScanned: m.filesScanned, totalFindings: m.totalFindings,
      blockingCount: m.blockingCount, advisoryCount: m.advisoryCount, notCheckedCount: m.notCheckedCount,
    },
    findings: m.findings, rollups: m.rollups, notChecked: m.notChecked,
    aibom: { components: m.bomComponents, sha256: m.bomSha256, summary: m.aibomSummary },
    attestation: m.attestation, artifacts: m.artifacts,
    ...(gateReport && gateReport.coverage ? { coverage: gateReport.coverage } : {}),
    ...(gateReport && gateReport.remediationEstimate ? { remediationEstimate: gateReport.remediationEstimate } : {}),
    ...(gateReport && gateReport.sbom ? { sbom: gateReport.sbom } : {}),
  }, null, 2)}\n`;
}

module.exports = {
  renderReport, renderPlainEnglishMarkdown, renderAuditorMarkdown,
  renderHtmlReport, renderSarifReport, validateSarif210, escapeHtml,
  // Run-level roll-ups: one definition (pack-rollup.js), reached by packs through this allow-listed import.
  isSoc2Framework, excludeSoc2, buildRollup, splitRollups,
};
