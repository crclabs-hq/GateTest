'use strict';

/**
 * Offline Multi-Repo Fleet Executive Risk Scorecard & Air-Gap Boardroom Renderer.
 *
 * Pure, zero-egress executive fleet risk aggregator and Markdown/HTML boardroom
 * publisher for sovereign verification appliances, M&A portfolios, and agency
 * multi-site estates. Enforces strict four-state honesty, deterministic ranking,
 * canonical SHA-256 digests, strict CSP + HTML escaping, and atomic symlink-safe
 * bundle writes (`O_NOFOLLOW` + `fstatSync`).
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const SCORECARD_SCHEMA_VERSION = 'gatetest.executive-scorecard.v1';
const SCORECARD_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src data:;";
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const GRADE_ORDER = Object.freeze(['A', 'B', 'C', 'D', 'F']);
const VERDICT_WEIGHT = Object.freeze({ BLOCKED: 4, 'NOT CHECKED': 3, ADVISORY: 2, PASSED: 1 });

const BOARDROOM_STYLES = [
  'body{font-family:system-ui,-apple-system,sans-serif;max-width:1120px;margin:2rem auto;padding:0 1.25rem;color:#0f172a;background:#fff;line-height:1.5}',
  'header{border-bottom:2px solid #e2e8f0;padding-bottom:1.25rem;margin-bottom:1.5rem}.badges{display:flex;gap:.5rem;flex-wrap:wrap;align-items:center;margin-bottom:.75rem}',
  '.badge{display:inline-block;padding:.25rem .75rem;border-radius:999px;font-weight:700;font-size:.82rem;letter-spacing:.03em}',
  '.v-passed{background:#dcfce7;color:#166534}.v-blocked{background:#fee2e2;color:#991b1b}.v-advisory{background:#fef3c7;color:#92400e}.v-not-checked{background:#e2e8f0;color:#334155}',
  '.grade{background:#0f172a;color:#fff}.score{background:#f1f5f9;color:#0f172a;border:1px solid #cbd5e1}',
  '.kpis{display:grid;grid-template-columns:repeat(auto-fit,minmax(160px,1fr));gap:.75rem;margin:1rem 0}',
  '.kpi{border:1px solid #cbd5e1;border-radius:8px;padding:.7rem .9rem;background:#f8fafc}.kpi-label{font-size:.74rem;text-transform:uppercase;color:#475569;display:block;letter-spacing:.03em}.kpi-val{font-size:1.25rem;font-weight:700}',
  'h1{margin:.25rem 0 .4rem;font-size:1.65rem}h2{margin-top:1.75rem;border-bottom:1px solid #e2e8f0;padding-bottom:.35rem;font-size:1.2rem}',
  'table{width:100%;border-collapse:collapse;margin:.85rem 0;font-size:.86rem}th,td{border:1px solid #cbd5e1;padding:.45rem .6rem;text-align:left;vertical-align:top}th{background:#f1f5f9;font-weight:700}',
  '.callout{border:1px solid #d97706;background:#fffbeb;border-radius:6px;padding:.75rem 1rem;margin:1rem 0}',
  '.card{border:1px solid #cbd5e1;border-left:4px solid #64748b;border-radius:6px;padding:.75rem 1rem;margin:.65rem 0}.card-p0{border-left-color:#b91c1c}.card-p1{border-left-color:#d97706}.card-p2{border-left-color:#2563eb}',
  '.tag{display:inline-block;font-size:.72rem;font-weight:700;padding:.1rem .45rem;border-radius:4px;background:#e2e8f0;color:#1e293b;margin-right:.35rem}',
  'code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:.84em}.muted{color:#475569}footer{margin-top:2rem;padding-top:1rem;border-top:1px solid #e2e8f0;font-size:.82rem;color:#475569}',
].join('');

function escapeHtml(value) {
  if (value === null || value === undefined) return '';
  return String(value)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;').replace(/`/g, '&#96;').replace(/=/g, '&#61;');
}

const escapeMdCell = (v) => (v === null || v === undefined ? '' : String(v).replace(/\r?\n/g, ' ').replace(/\|/g, '\\|'));
const asciiCompare = (a, b) => (a < b ? -1 : (a > b ? 1 : 0));
const clampNonNegInt = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0; };
const clampNonNegHours = (v) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? Math.round(n * 10) / 10 : 0; };

function normalizeStringList(raw) {
  if (!Array.isArray(raw)) return [];
  const unique = new Set();
  for (const item of raw) {
    if (item === null || item === undefined) continue;
    const text = String(item).trim();
    if (text.length > 0) unique.add(text);
  }
  return Array.from(unique).sort(asciiCompare);
}

function canonicalizeValue(value) {
  if (Array.isArray(value)) return value.map(canonicalizeValue);
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort(asciiCompare)) {
      if (value[key] !== undefined) out[key] = canonicalizeValue(value[key]);
    }
    return out;
  }
  return value;
}

const computeCanonicalDigest = (payload) => crypto.createHash('sha256')
  .update(JSON.stringify(canonicalizeValue(payload)), 'utf8').digest('hex');

function parseRawVerdict(raw) {
  const norm = String(raw || '').toUpperCase().trim().replace(/_/g, ' ');
  return (norm === 'PASSED' || norm === 'BLOCKED' || norm === 'ADVISORY' || norm === 'NOT CHECKED') ? norm : 'NOT CHECKED';
}

function normalizeRepoEntry(rawEntry) {
  const e = rawEntry && typeof rawEntry === 'object' ? rawEntry : {};
  const repo = String(e.repo || 'unspecified-repo').trim() || 'unspecified-repo';
  const commitSha = String(e.commitSha || 'unrecorded').trim() || 'unrecorded';
  const blockingCount = clampNonNegInt(e.blockingCount);
  const advisoryCount = clampNonNegInt(e.advisoryCount);
  const notCheckedModules = normalizeStringList(e.notCheckedModules);
  const attestationVerified = e.attestationVerified === true;
  const remediationHours = clampNonNegHours(e.remediationHours);
  const tags = normalizeStringList(e.tags);
  const message = e.message !== undefined && e.message !== null ? String(e.message).trim() : '';

  const rawVerdict = parseRawVerdict(e.verdict);
  let verdict = rawVerdict;
  if (blockingCount > 0 || rawVerdict === 'BLOCKED') verdict = 'BLOCKED';
  else if (rawVerdict === 'NOT CHECKED' || notCheckedModules.length > 0) verdict = 'NOT CHECKED';
  else if (rawVerdict === 'ADVISORY' || advisoryCount > 0) verdict = 'ADVISORY';

  const baseRisk = verdict === 'BLOCKED' ? 50 : (verdict === 'NOT CHECKED' ? 30 : (verdict === 'ADVISORY' ? 10 : 0));
  const riskScore = baseRisk + blockingCount * 15 + notCheckedModules.length * 6
    + (attestationVerified ? 0 : 10) + advisoryCount * 2 + Math.min(20, Math.round(remediationHours));

  return {
    repo, commitSha, verdict, blockingCount, advisoryCount,
    notCheckedModules, attestationVerified, remediationHours, tags, message, riskScore,
  };
}

function capGrade(baseGrade, maxGrade) {
  const b = GRADE_ORDER.indexOf(baseGrade);
  const m = GRADE_ORDER.indexOf(maxGrade);
  return b < 0 ? maxGrade : (m < 0 ? baseGrade : GRADE_ORDER[Math.max(b, m)]);
}

const scoreToGrade = (s) => (s >= 90 ? 'A' : (s >= 80 ? 'B' : (s >= 70 ? 'C' : (s >= 60 ? 'D' : 'F'))));

function buildPriorities(rankedRepos) {
  const priorities = [];
  for (const r of rankedRepos) {
    if (r.verdict === 'PASSED' && r.attestationVerified && r.remediationHours === 0) continue;
    let priority = 'P2';
    let action = `Review ${r.advisoryCount} advisory finding(s) and schedule hardening.`;
    if (r.verdict === 'BLOCKED') {
      priority = 'P0';
      action = `Resolve ${r.blockingCount} blocking finding(s) and re-verify before release.`;
    } else if (r.verdict === 'NOT CHECKED') {
      priority = 'P1';
      action = r.notCheckedModules.length > 0
        ? `Run missing verification modules (${r.notCheckedModules.join(', ')}) to close coverage gap.`
        : 'Execute full deterministic verification suite to resolve NOT CHECKED status.';
    } else if (!r.attestationVerified) {
      priority = 'P1';
      action = 'Generate and verify Ed25519 merge attestation against the fleet trust bundle.';
    }
    priorities.push({
      rank: priorities.length + 1, priority, repo: r.repo, verdict: r.verdict,
      remediationHours: r.remediationHours, summary: r.message || action, action,
    });
    if (priorities.length >= 10) break;
  }
  return priorities;
}

function buildFleetScorecard(repoEntries, opts = {}) {
  const options = opts && typeof opts === 'object' ? opts : {};
  const fleetName = String(options.fleetName || 'Sovereign Portfolio Fleet').trim() || 'Sovereign Portfolio Fleet';
  const organization = options.organization ? String(options.organization).trim() : null;
  const generatedAt = options.generatedAt ? String(options.generatedAt).trim() : null;
  const message = options.message ? String(options.message).trim() : '';
  const rawList = Array.isArray(repoEntries) ? repoEntries.filter((x) => x && typeof x === 'object') : [];

  if (rawList.length === 0) {
    const emptyPayload = {
      schemaVersion: SCORECARD_SCHEMA_VERSION, fleetName, organization, generatedAt, message,
      fleetVerdict: 'NOT CHECKED', grade: 'N/A', score: null,
      totals: {
        totalRepos: 0, passedRepos: 0, blockedRepos: 0, advisoryRepos: 0, notCheckedRepos: 0,
        totalBlocking: 0, totalAdvisory: 0, totalNotCheckedModules: 0,
        verifiedAttestationCount: 0, unverifiedAttestationCount: 0,
        verifiedAttestationPct: 0, totalRemediationHours: 0,
      },
      honestyNotes: ['No repository entries provided; fleet posture is strictly NOT CHECKED.'],
      repos: [], priorities: [],
    };
    return { ...emptyPayload, digestAlgorithm: 'sha256', digest: computeCanonicalDigest(emptyPayload) };
  }

  const normalized = rawList.map(normalizeRepoEntry);
  normalized.sort((a, b) => (b.riskScore - a.riskScore)
    || (VERDICT_WEIGHT[b.verdict] - VERDICT_WEIGHT[a.verdict])
    || (b.blockingCount - a.blockingCount)
    || (b.remediationHours - a.remediationHours)
    || (b.advisoryCount - a.advisoryCount)
    || asciiCompare(a.repo, b.repo)
    || asciiCompare(a.commitSha, b.commitSha));

  const rankedRepos = normalized.map((r, idx) => ({ riskRank: idx + 1, ...r }));
  let passedRepos = 0; let blockedRepos = 0; let advisoryRepos = 0; let notCheckedRepos = 0;
  let totalBlocking = 0; let totalAdvisory = 0; let totalNotCheckedModules = 0;
  let verifiedAttestationCount = 0; let totalRemediationHoursRaw = 0;

  for (const r of rankedRepos) {
    if (r.verdict === 'PASSED') passedRepos += 1;
    else if (r.verdict === 'BLOCKED') blockedRepos += 1;
    else if (r.verdict === 'ADVISORY') advisoryRepos += 1;
    else notCheckedRepos += 1;
    totalBlocking += r.blockingCount;
    totalAdvisory += r.advisoryCount;
    totalNotCheckedModules += r.notCheckedModules.length;
    if (r.attestationVerified) verifiedAttestationCount += 1;
    totalRemediationHoursRaw += r.remediationHours;
  }

  const totalRepos = rankedRepos.length;
  const unverifiedAttestationCount = totalRepos - verifiedAttestationCount;
  const verifiedAttestationPct = Math.round((verifiedAttestationCount / totalRepos) * 1000) / 10;
  const totalRemediationHours = Math.round(totalRemediationHoursRaw * 10) / 10;

  let fleetVerdict = 'PASSED';
  if (blockedRepos > 0 || totalBlocking > 0) fleetVerdict = 'BLOCKED';
  else if (notCheckedRepos > 0 || totalNotCheckedModules > 0) fleetVerdict = 'NOT CHECKED';
  else if (advisoryRepos > 0 || totalAdvisory > 0) fleetVerdict = 'ADVISORY';

  const blockingPenalty = Math.min(65, blockedRepos * 18 + totalBlocking * 5);
  const notCheckedPenalty = Math.min(35, notCheckedRepos * 12 + totalNotCheckedModules * 3);
  const unverifiedPenalty = Math.min(20, unverifiedAttestationCount * 8);
  const advisoryPenalty = Math.min(15, advisoryRepos * 2 + totalAdvisory * 1);
  const score = Math.max(0, Math.min(100, Math.round(
    100 - blockingPenalty - notCheckedPenalty - unverifiedPenalty - advisoryPenalty,
  )));

  let grade = scoreToGrade(score);
  const honestyNotes = [];
  if (blockedRepos > 0 || totalBlocking > 0) {
    grade = capGrade(grade, blockedRepos >= 2 || totalBlocking >= 5 || score < 60 ? 'F' : 'D');
    honestyNotes.push(`Grade capped at ${grade}: ${blockedRepos} blocked repo(s) with ${totalBlocking} blocking finding(s).`);
  }
  if (notCheckedRepos > 0 || totalNotCheckedModules > 0) {
    grade = capGrade(grade, 'C');
    honestyNotes.push(`Grade cannot be A: ${notCheckedRepos} repo(s) report NOT CHECKED coverage gaps.`);
  }
  if (unverifiedAttestationCount > 0) {
    grade = capGrade(grade, 'B');
    honestyNotes.push(`Grade cannot be A: ${unverifiedAttestationCount} repo(s) lack verified cryptographic attestation.`);
  }

  const payload = {
    schemaVersion: SCORECARD_SCHEMA_VERSION, fleetName, organization, generatedAt, message,
    fleetVerdict, grade, score,
    totals: {
      totalRepos, passedRepos, blockedRepos, advisoryRepos, notCheckedRepos,
      totalBlocking, totalAdvisory, totalNotCheckedModules,
      verifiedAttestationCount, unverifiedAttestationCount,
      verifiedAttestationPct, totalRemediationHours,
    },
    honestyNotes, repos: rankedRepos, priorities: buildPriorities(rankedRepos),
  };
  return { ...payload, digestAlgorithm: 'sha256', digest: computeCanonicalDigest(payload) };
}

const ensureScorecard = (v) => (v && typeof v === 'object' && v.schemaVersion === SCORECARD_SCHEMA_VERSION
  ? v : buildFleetScorecard(Array.isArray(v) ? v : []));

function kpiRows(sc) {
  const t = sc.totals;
  return [
    ['Total Repositories', String(t.totalRepos)], ['Passed', String(t.passedRepos)],
    ['Blocked', String(t.blockedRepos)], ['Advisory', String(t.advisoryRepos)],
    ['Not Checked', String(t.notCheckedRepos)], ['Blocking Findings', String(t.totalBlocking)],
    ['Advisory Findings', String(t.totalAdvisory)],
    ['Verified Attestations', `${t.verifiedAttestationPct}% (${t.verifiedAttestationCount}/${t.totalRepos})`],
    ['Est. Remediation Effort', `${t.totalRemediationHours} hrs`],
  ];
}

function renderScorecardMarkdown(scorecard) {
  const sc = ensureScorecard(scorecard);
  const scoreLabel = sc.score === null ? 'N/A' : `${sc.score}/100`;
  const lines = [
    `# Executive Fleet Risk Scorecard — ${sc.fleetVerdict}`, '',
    `- **Fleet:** ${escapeMdCell(sc.fleetName)}`,
    ...(sc.organization ? [`- **Organization:** ${escapeMdCell(sc.organization)}`] : []),
    `- **Posture Verdict:** \`${sc.fleetVerdict}\``, `- **Executive Grade:** \`${sc.grade}\``,
    `- **Fleet Score:** \`${scoreLabel}\``, `- **Canonical Digest (SHA-256):** \`${sc.digest}\``,
    ...(sc.message ? [`- **Executive Note:** ${escapeMdCell(sc.message)}`] : []), '',
    '## KPI Summary', '', '| Metric | Value |', '| --- | --- |',
    ...kpiRows(sc).map(([k, v]) => `| ${k} | ${escapeMdCell(v)} |`), '',
  ];
  if (sc.honestyNotes.length > 0) {
    lines.push('## Four-State Honesty Notes', '', ...sc.honestyNotes.map((n) => `- ${escapeMdCell(n)}`), '');
  }
  lines.push('## Risk-Ranked Repositories', '');
  if (sc.repos.length === 0) {
    lines.push('No repositories were evaluated (`NOT CHECKED`).', '');
  } else {
    lines.push(
      '| Rank | Repository | Commit | Verdict | Blocking | Advisory | Not Checked | Attestation | Est. Hours | Notes |',
      '| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |',
    );
    for (const r of sc.repos) {
      const nc = r.notCheckedModules.length > 0 ? r.notCheckedModules.join(', ') : 'none';
      const note = r.message || (r.tags.length > 0 ? r.tags.join(', ') : '-');
      lines.push(
        `| ${r.riskRank} | \`${escapeMdCell(r.repo)}\` | \`${escapeMdCell(r.commitSha)}\` | \`${r.verdict}\` `
        + `| ${r.blockingCount} | ${r.advisoryCount} | ${escapeMdCell(nc)} | ${r.attestationVerified ? 'verified' : 'unverified'} `
        + `| ${r.remediationHours} | ${escapeMdCell(note)} |`,
      );
    }
    lines.push('');
  }
  lines.push('## Top Remediation Priorities', '');
  if (sc.priorities.length === 0) {
    lines.push(sc.fleetVerdict === 'PASSED'
      ? 'No remediation actions required. All repositories passed with verified attestations.'
      : 'Supply verified repository scan results to establish fleet posture.', '');
  } else {
    for (const p of sc.priorities) {
      lines.push(`${p.rank}. **[${p.priority}] \`${escapeMdCell(p.repo)}\`** (\`${p.verdict}\`, ${p.remediationHours} hrs) — ${escapeMdCell(p.summary)} | Action: ${escapeMdCell(p.action)}`);
    }
    lines.push('');
  }
  return lines.join('\n');
}

const verdictCssClass = (v) => (v === 'PASSED' ? 'v-passed'
  : (v === 'BLOCKED' ? 'v-blocked' : (v === 'ADVISORY' ? 'v-advisory' : 'v-not-checked')));

function renderScorecardHtml(scorecard) {
  const sc = ensureScorecard(scorecard);
  const scoreLabel = sc.score === null ? 'N/A' : `${sc.score}/100`;
  const kpiHtml = kpiRows(sc).map(([label, val]) => (
    `<div class="kpi"><span class="kpi-label">${escapeHtml(label)}</span><span class="kpi-val">${escapeHtml(val)}</span></div>`
  )).join('');
  const honestyHtml = sc.honestyNotes.length === 0 ? ''
    : `<section class="callout"><strong>Four-State Honesty &amp; Grading Policy:</strong><ul>${
      sc.honestyNotes.map((n) => `<li>${escapeHtml(n)}</li>`).join('')
    }</ul></section>`;
  const repoRows = sc.repos.length === 0
    ? '<tr><td colspan="10" class="muted">No repositories were evaluated (NOT CHECKED).</td></tr>'
    : sc.repos.map((r) => {
      const nc = r.notCheckedModules.length > 0 ? r.notCheckedModules.join(', ') : 'none';
      const note = r.message || (r.tags.length > 0 ? r.tags.join(', ') : '-');
      return `<tr><td>${r.riskRank}</td><td><code>${escapeHtml(r.repo)}</code></td><td><code>${escapeHtml(r.commitSha)}</code></td>`
        + `<td><span class="badge ${verdictCssClass(r.verdict)}">${escapeHtml(r.verdict)}</span></td>`
        + `<td>${r.blockingCount}</td><td>${r.advisoryCount}</td><td>${escapeHtml(nc)}</td>`
        + `<td>${r.attestationVerified ? 'verified' : 'unverified'}</td><td>${escapeHtml(String(r.remediationHours))}</td>`
        + `<td>${escapeHtml(note)}</td></tr>`;
    }).join('\n');
  const priorityHtml = sc.priorities.length === 0
    ? `<p class="muted">${escapeHtml(sc.fleetVerdict === 'PASSED'
      ? 'No remediation actions required. All repositories passed with verified attestations.'
      : 'Supply verified repository scan results to establish fleet posture.')}</p>`
    : sc.priorities.map((p) => {
      const cls = p.priority === 'P0' ? 'card-p0' : (p.priority === 'P1' ? 'card-p1' : 'card-p2');
      return `<article class="card ${cls}"><h3>${p.rank}. <span class="tag">${escapeHtml(p.priority)}</span>`
        + `<code>${escapeHtml(p.repo)}</code> <span class="badge ${verdictCssClass(p.verdict)}">${escapeHtml(p.verdict)}</span></h3>`
        + `<p><strong>Summary:</strong> ${escapeHtml(p.summary)}</p>`
        + `<p><strong>Action:</strong> ${escapeHtml(p.action)} &middot; <strong>Est. Hours:</strong> ${escapeHtml(String(p.remediationHours))}</p></article>`;
    }).join('\n');
  const orgLine = sc.organization ? ` &middot; Organization: <strong>${escapeHtml(sc.organization)}</strong>` : '';
  const msgHtml = sc.message ? `<p><strong>Executive Note:</strong> ${escapeHtml(sc.message)}</p>` : '';

  return [
    '<!DOCTYPE html><html lang="en"><head><meta charset="utf-8">',
    `<meta http-equiv="Content-Security-Policy" content="${SCORECARD_CSP}">`,
    `<title>Executive Fleet Risk Scorecard - ${escapeHtml(sc.fleetName)} (${escapeHtml(sc.fleetVerdict)})</title>`,
    `<style>${BOARDROOM_STYLES}</style></head><body>`,
    `<header><div class="badges"><span class="badge ${verdictCssClass(sc.fleetVerdict)}">${escapeHtml(sc.fleetVerdict)}</span>`
    + `<span class="badge grade">Grade: ${escapeHtml(sc.grade)}</span>`
    + `<span class="badge score">Score: ${escapeHtml(scoreLabel)}</span></div>`
    + `<h1>Executive Fleet Risk Scorecard</h1>`
    + `<p class="muted">Fleet: <strong>${escapeHtml(sc.fleetName)}</strong>${orgLine}</p>${msgHtml}`
    + `<div class="kpis">${kpiHtml}</div></header>`,
    honestyHtml,
    `<section><h2>Risk-Ranked Repositories</h2><table><thead><tr><th>Rank</th><th>Repository</th><th>Commit</th>`
    + `<th>Verdict</th><th>Blocking</th><th>Advisory</th><th>Not Checked</th><th>Attestation</th><th>Est. Hours</th><th>Notes</th></tr></thead>`
    + `<tbody>${repoRows}</tbody></table></section>`,
    `<section><h2>Top Remediation Priorities</h2>${priorityHtml}</section>`,
    `<footer><strong>Canonical SHA-256 Digest:</strong> <code>${escapeHtml(sc.digest)}</code>`
    + ` &middot; Schema: <code>${escapeHtml(sc.schemaVersion)}</code></footer>`,
    '</body></html>', '',
  ].join('\n');
}

function makeFsError(code, msg) { const err = new Error(msg); err.code = code; return err; }

function verifyRealDirectoryNoFollow(absDir) {
  try { fs.mkdirSync(absDir, { recursive: true }); } catch (err) { if (!err || err.code !== 'EEXIST') throw err; }
  let dirFd;
  try { dirFd = fs.openSync(absDir, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && err.code === 'ELOOP') throw makeFsError('ELOOP', 'Refusing to write scorecard bundle into symlink directory (O_NOFOLLOW)');
    throw err;
  }
  try { if (!fs.fstatSync(dirFd).isDirectory()) throw makeFsError('ENOTDIR', 'Output path is not a directory'); } finally { fs.closeSync(dirFd); }
}

function writeFileAtomicNoFollow(targetPath, content) {
  let probeFd = -1;
  try { probeFd = fs.openSync(targetPath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && err.code === 'ELOOP') throw makeFsError('ELOOP', 'Refusing to overwrite symlink target (O_NOFOLLOW)');
    if (!err || err.code !== 'ENOENT') throw err;
  }
  if (probeFd !== -1) {
    try { if (!fs.fstatSync(probeFd).isFile()) throw makeFsError('ENOTFILE', 'Refusing to overwrite non-regular target file'); } finally { fs.closeSync(probeFd); }
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
  let tmpFd = -1; let createdTmp = false;
  try {
    tmpFd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    createdTmp = true;
    if (!fs.fstatSync(tmpFd).isFile()) throw makeFsError('ENOTFILE', 'Temporary target is not a regular file');
    const buf = Buffer.from(content, 'utf8');
    for (let offset = 0; offset < buf.length;) offset += fs.writeSync(tmpFd, buf, offset, buf.length - offset);
    fs.fsyncSync(tmpFd);
    fs.closeSync(tmpFd); tmpFd = -1;
    fs.renameSync(tmpPath, targetPath); createdTmp = false;
  } catch (err) {
    if (tmpFd !== -1) { try { fs.closeSync(tmpFd); } catch { /* error-ok: preserving primary write error */ } }
    if (createdTmp) { try { fs.rmSync(tmpPath, { force: true }); } catch { /* error-ok: best-effort temp cleanup */ } }
    throw err;
  }
  return targetPath;
}

function writeScorecardBundle(outDir, scorecard) {
  if (typeof outDir !== 'string' || outDir.trim().length === 0 || outDir.includes('\0')) {
    throw new TypeError('outDir must be a non-empty filesystem path without NUL bytes');
  }
  const absDir = path.resolve(outDir);
  verifyRealDirectoryNoFollow(absDir);
  const sc = ensureScorecard(scorecard);
  const files = {
    json: writeFileAtomicNoFollow(path.join(absDir, 'scorecard.json'), `${JSON.stringify(sc, null, 2)}\n`),
    markdown: writeFileAtomicNoFollow(path.join(absDir, 'scorecard.md'), renderScorecardMarkdown(sc)),
    html: writeFileAtomicNoFollow(path.join(absDir, 'scorecard.html'), renderScorecardHtml(sc)),
  };
  return { outDir: absDir, files, digest: sc.digest, fleetVerdict: sc.fleetVerdict, grade: sc.grade };
}

module.exports = {
  SCORECARD_SCHEMA_VERSION, SCORECARD_CSP, escapeHtml,
  buildFleetScorecard, renderScorecardMarkdown, renderScorecardHtml, writeScorecardBundle,
};
