'use strict';

/**
 * Sovereign Executive CISO & Board Security & Compliance Briefing Generator.
 * Reuses `collectPortalRepos` for offline Ed25519 verification, realpath containment,
 * symlink refusal, and CRA/AI Act/SBOM/AIBOM inspection. Emits print-ready zero-JS
 * HTML, 1-page Markdown, JSON, and optional Ed25519 DSSE v1 in-toto attestation.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { collectPortalRepos, PORTAL_CSP } = require('./sovereign-portal');
const { escapeHtml } = require('./sovereign-console');
const { sanitizeColor } = require('./template-escape');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const BOARD_BRIEF_PREDICATE_TYPE = 'https://gatetest.io/attestations/sovereign-board-brief/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_KEY_BYTES = 64 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const isContainedPath = (realRoot, realTarget) => {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realTarget === realRoot || realTarget.startsWith(prefix);
};

function makeSymlinkError(label, targetPath) {
  const err = new Error(`Symlink refused by O_NOFOLLOW for ${label}: ${targetPath}`);
  err.code = 'ELOOP';
  return err;
}

function assertNotSymlink(targetPath, label) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch (err) { if (err && err.code === 'ENOENT') return null; throw err; }
  if (st.isSymbolicLink()) throw makeSymlinkError(label, targetPath);
  return st;
}

function readRegularFileNoFollow(filePath, label, maxBytes = MAX_KEY_BYTES) {
  const resolved = path.resolve(String(filePath));
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw makeSymlinkError(label, resolved);
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) { const e = new Error(`${label} must be a regular file: ${resolved}`); e.code = 'EINVAL'; throw e; }
    if (stat.size > maxBytes) { const e = new Error(`${label} exceeds size ceiling (${stat.size} > ${maxBytes} bytes)`); e.code = 'EFBIG'; throw e; }
    return fs.readFileSync(fd, 'utf8');
  } finally { fs.closeSync(fd); }
}

const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

const safeHexEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && a.length === b.length
  && crypto.timingSafeEqual(Buffer.from(a, 'utf8'), Buffer.from(b, 'utf8'));

/** Deterministic executive grade: A, B, C, D, F, or NOT CHECKED (0 repos). */
function computePortfolioGrade(summary) {
  if (!summary || typeof summary !== 'object') return 'NOT CHECKED';
  const repoCount = Number(summary.totalRepos);
  if (!Number.isFinite(repoCount) || repoCount <= 0) return 'NOT CHECKED';
  const passed = Number(summary.passed) || 0;
  const blocked = Number(summary.blocked) || 0;
  const notChecked = Number(summary.notChecked) || 0;
  const sigPct = typeof summary.signatureCoveragePct === 'number' && Number.isFinite(summary.signatureCoveragePct)
    ? summary.signatureCoveragePct
    : Math.round(((Number(summary.verifiedSignatures) || 0) / repoCount) * 100);
  if (blocked > 0) return (blocked / repoCount) <= 0.25 ? 'D' : 'F';
  if (passed === repoCount && notChecked === 0 && sigPct === 100) return 'A';
  return (passed / repoCount) >= 0.8 ? 'B' : 'C';
}

function derivePortfolioVerdict(ok, s) {
  if (!ok || s.totalRepos === 0) return 'NOT CHECKED';
  if (s.blocked > 0) return 'BLOCKED';
  if (s.notChecked > 0 || s.skippedEntries > 0) return 'NOT CHECKED';
  return s.advisory > 0 ? 'ADVISORY' : 'PASSED';
}

function collectGaps(repos, notCheckedEntries, reason) {
  const gaps = [];
  if (reason) gaps.push({ target: 'portfolio', status: 'NOT CHECKED', reason });
  for (const item of notCheckedEntries) gaps.push({ target: item.name, status: 'NOT CHECKED', reason: item.reason });
  for (const r of repos) {
    if (r.verdict === 'NOT CHECKED') gaps.push({ target: r.slug, status: 'NOT CHECKED', reason: 'Repository verdict is NOT CHECKED (incomplete evidence)' });
    if (!r.attestationVerified) gaps.push({ target: r.slug, status: r.attestationStatus, reason: `Ed25519 merge attestation not verified (${r.attestationStatus})` });
    if (!r.craVerified) gaps.push({ target: r.slug, status: r.craStatus, reason: `EU CRA Annex dossier not verified (${r.craStatus})` });
    for (const ref of r.refusedFiles || []) gaps.push({ target: `${r.slug}/${ref.file || 'artifact'}`, status: 'BLOCKED', reason: ref.reason || 'Artifact refused' });
  }
  return gaps;
}

const mdCell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ').trim();
const toneForVerdict = (v) => (v === 'PASSED' ? '#15803d' : (v === 'BLOCKED' ? '#b91c1c' : (v === 'ADVISORY' ? '#b45309' : '#475569')));
const toneForGrade = (g) => (g === 'A' ? '#15803d' : (g === 'B' ? '#0f766e' : (g === 'C' ? '#b45309' : (g === 'D' || g === 'F' ? '#b91c1c' : '#475569'))));

function renderMarkdownBrief(brief) {
  const s = brief.summary;
  const repoTable = brief.repos.length === 0
    ? '| _None_ | NOT CHECKED | - | - | - | 0 / 0 | 0 | - |'
    : brief.repos.map((r) => `| ${mdCell(r.slug)} | ${mdCell(r.verdict)} | ${mdCell(r.attestationStatus)} | ${mdCell(r.craStatus)} | ${mdCell(r.aiActStatus)} | ${r.sbomCount} / ${r.aibomCount} | ${r.findingCount} | \`${r.digestSha256.slice(0, 12)}\` |`).join('\n');
  const gapLines = brief.gaps.length === 0
    ? '- None — all discovered repositories passed cryptographic and compliance checks.'
    : brief.gaps.map((g) => `- **${mdCell(g.target)}** (${mdCell(g.status)}): ${mdCell(g.reason)}`).join('\n');
  const sigLine = brief.dsse ? `Signed (Ed25519 DSSE v1, keyid \`${brief.signingKeyId.slice(0, 16)}\`)` : 'Unsigned (no `--sign-key` provided)';
  return [
    `# ${mdCell(brief.title)}`, '',
    `**Organization:** ${mdCell(brief.org)} | **Portfolio Grade:** \`${brief.grade}\` | **Verdict:** \`${brief.verdict}\` | **Generated:** ${mdCell(brief.generatedAt)}`, '',
    '## Executive Risk Summary', '', '| Metric | Value |', '| --- | --- |',
    `| Portfolio Grade / Verdict | **${brief.grade}** / **${brief.verdict}** |`,
    `| Repositories Evaluated | ${s.totalRepos} (${s.passed} PASSED, ${s.blocked} BLOCKED, ${s.advisory} ADVISORY, ${s.notChecked} NOT CHECKED) |`,
    `| Ed25519 Signature Coverage | ${s.verifiedSignatures}/${s.totalRepos} (${s.signatureCoveragePct}%) |`,
    `| EU CRA Annex Coverage | ${s.craVerified}/${s.totalRepos} (${s.craCoveragePct}%) |`,
    `| EU AI Act Dossiers | ${s.aiActDossiers}/${s.totalRepos} repositories |`,
    `| Supply Chain Inventory | ${s.totalSbomComponents} SBOM · ${s.totalAibomComponents} AIBOM · ${s.totalFindings} findings |`, '',
    '## Portfolio Risk Table', '',
    '| Repository | Verdict | Ed25519 | EU CRA | EU AI Act | SBOM / AIBOM | Findings | Digest |',
    '| --- | --- | --- | --- | --- | --- | --- | --- |', repoTable, '',
    '## Cryptographic Proof & Regulatory Readiness', '',
    `- **Offline Signature Verification:** ${s.verifiedSignatures}/${s.totalRepos} (${s.signatureCoveragePct}%) offline Ed25519 DSSE v1 verified.`,
    `- **EU CRA (Regulation (EU) 2024/2847):** ${s.craVerified}/${s.totalRepos} (${s.craCoveragePct}%) verified Annex technical dossiers.`,
    `- **EU AI Act Conformity:** ${s.aiActDossiers} dossiers present covering ${s.totalAibomComponents} AIBOM components.`,
    `- **Brief Attestation:** ${sigLine}.`, '',
    '## Explicit Unverified & NOT CHECKED Gaps', '', gapLines, '',
    `## Deterministic Brief Digest\n\n- **SHA-256:** \`${brief.briefDigestSha256}\`\n`,
  ].join('\n');
}

function renderHtmlBrief(brief) {
  const s = brief.summary;
  const vTone = toneForVerdict(brief.verdict);
  const gTone = toneForGrade(brief.grade);
  const repoRows = brief.repos.length === 0
    ? '<tr><td colspan="7" class="muted">No verified repository evidence bundles discovered (NOT CHECKED).</td></tr>'
    : brief.repos.map((r) => {
      const rTone = toneForVerdict(r.verdict);
      return `<tr><td><strong>${escapeHtml(r.slug)}</strong><div class="muted"><code>${escapeHtml(r.digestSha256.slice(0, 12))}</code></div></td>`
        + `<td><span class="pill" style="border-color:${sanitizeColor(rTone)};color:${sanitizeColor(rTone)}">${escapeHtml(r.verdict)}</span></td>`
        + `<td>${escapeHtml(r.attestationStatus)}</td><td>${escapeHtml(r.craStatus)}</td><td>${escapeHtml(r.aiActStatus)}</td>`
        + `<td>${escapeHtml(r.sbomCount)} / ${escapeHtml(r.aibomCount)}</td><td>${escapeHtml(r.findingCount)}</td></tr>`;
    }).join('');
  const gapRows = brief.gaps.length === 0
    ? '<tr><td colspan="3" class="muted">None — all discovered repositories passed cryptographic and compliance verification.</td></tr>'
    : brief.gaps.map((g) => `<tr><td><code>${escapeHtml(g.target)}</code></td><td><span class="pill">${escapeHtml(g.status)}</span></td><td>${escapeHtml(g.reason)}</td></tr>`).join('');
  const sigBadge = brief.dsse ? `Ed25519 DSSE Signed (${escapeHtml(brief.signingKeyId.slice(0, 16))})` : 'Unsigned Brief';
  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PORTAL_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(brief.title)} — ${escapeHtml(brief.org)}</title>
<style>
  *{box-sizing:border-box}body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#f8fafc;color:#0f172a;line-height:1.45}
  main{max-width:980px;margin:0 auto;padding:28px 24px 44px;background:#ffffff}
  header{display:flex;justify-content:space-between;align-items:flex-start;gap:16px;border-bottom:2px solid #0f172a;padding-bottom:14px;margin-bottom:20px;flex-wrap:wrap}
  h1{margin:0 0 4px;font-size:22px}h2{margin:20px 0 10px;font-size:13px;text-transform:uppercase;letter-spacing:.08em;color:#334155;border-bottom:1px solid #e2e8f0;padding-bottom:4px}
  .meta{font-size:12px;color:#475569}.badges{display:flex;gap:8px;align-items:center}
  .grade{display:inline-flex;align-items:center;justify-content:center;min-width:44px;padding:6px 12px;border-radius:8px;font-size:18px;font-weight:800;border:2px solid ${sanitizeColor(gTone)};color:${sanitizeColor(gTone)};background:#f8fafc}
  .verdict{display:inline-block;padding:6px 12px;border-radius:999px;font-size:12px;font-weight:700;border:1.5px solid ${sanitizeColor(vTone)};color:${sanitizeColor(vTone)};background:#f8fafc}
  .grid{display:grid;grid-template-columns:repeat(4,1fr);gap:10px;margin-bottom:18px}.card{border:1px solid #cbd5e1;border-radius:8px;padding:10px 12px;background:#f8fafc;break-inside:avoid}
  .label{font-size:10px;text-transform:uppercase;letter-spacing:.07em;color:#475569;margin-bottom:4px}.val{font-size:20px;font-weight:700}.muted{font-size:11px;color:#475569}
  table{width:100%;border-collapse:collapse;font-size:12px;margin-bottom:14px}th,td{text-align:left;padding:7px 9px;border:1px solid #cbd5e1;vertical-align:top}th{background:#f1f5f9;font-size:11px;text-transform:uppercase;color:#334155}
  .pill{display:inline-block;padding:2px 8px;border-radius:999px;font-size:11px;font-weight:600;border:1px solid #64748b;color:#334155;background:#ffffff}
  footer{margin-top:18px;padding-top:10px;border-top:1px solid #cbd5e1;font-size:11px;color:#475569;display:flex;justify-content:space-between;gap:12px;flex-wrap:wrap}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:11px;word-break:break-all}
  @media print{@page{size:A4;margin:12mm}body{background:#ffffff;-webkit-print-color-adjust:exact;print-color-adjust:exact}main{max-width:none;padding:0}section,table,tr,footer{break-inside:avoid}}
</style></head><body><main>
  <header>
    <div><h1>${escapeHtml(brief.title)}</h1><div class="meta">Organization: <strong>${escapeHtml(brief.org)}</strong> · Generated: ${escapeHtml(brief.generatedAt)} · ${sigBadge}</div></div>
    <div class="badges"><span class="grade" aria-label="Portfolio Grade">${escapeHtml(brief.grade)}</span><span class="verdict">${escapeHtml(brief.verdict)}</span></div>
  </header>
  <section class="grid">
    <article class="card"><div class="label">Repositories</div><div class="val">${escapeHtml(s.totalRepos)}</div><div class="muted">${escapeHtml(s.passed)} passed · ${escapeHtml(s.blocked)} blocked · ${escapeHtml(s.notChecked)} not checked</div></article>
    <article class="card"><div class="label">Ed25519 Coverage</div><div class="val">${escapeHtml(s.signatureCoveragePct)}%</div><div class="muted">${escapeHtml(s.verifiedSignatures)}/${escapeHtml(s.totalRepos)} offline verified</div></article>
    <article class="card"><div class="label">EU CRA Coverage</div><div class="val">${escapeHtml(s.craCoveragePct)}%</div><div class="muted">${escapeHtml(s.craVerified)}/${escapeHtml(s.totalRepos)} Annex dossiers</div></article>
    <article class="card"><div class="label">Supply Chain &amp; AI</div><div class="val">${escapeHtml(s.totalSbomComponents)} / ${escapeHtml(s.totalAibomComponents)}</div><div class="muted">SBOM / AIBOM · ${escapeHtml(s.aiActDossiers)} AI Act dossiers</div></article>
  </section>
  <section><h2>Portfolio Risk Matrix</h2><table><thead><tr><th>Repository</th><th>Verdict</th><th>Ed25519</th><th>EU CRA</th><th>EU AI Act</th><th>SBOM / AIBOM</th><th>Findings</th></tr></thead><tbody>${repoRows}</tbody></table></section>
  <section><h2>Explicit Unverified &amp; NOT CHECKED Gaps (${escapeHtml(brief.gaps.length)})</h2><table><thead><tr><th>Target</th><th>Status</th><th>Reason</th></tr></thead><tbody>${gapRows}</tbody></table></section>
  <footer><span>Zero-JS · Zero-Egress · Four-State Sovereign Evidence Brief</span><span>SHA-256: <code>${escapeHtml(brief.briefDigestSha256)}</code></span></footer>
</main></body></html>`;
}

function resolvePrivateKeyPem(opts) {
  if (typeof opts.privateKeyPem === 'string' && opts.privateKeyPem.trim()) return opts.privateKeyPem.trim();
  if (typeof opts.privateKeyPath === 'string' && opts.privateKeyPath.trim()) {
    return readRegularFileNoFollow(opts.privateKeyPath.trim(), 'privateKeyPath', MAX_KEY_BYTES).trim();
  }
  return null;
}

function signBriefDsse(payloadObj, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: payloadObj.org, digest: { sha256: payloadObj.briefDigestSha256 } }],
    predicateType: BOARD_BRIEF_PREDICATE_TYPE,
    predicate: payloadObj,
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { keyid, dsse: { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] } };
}

/** Verify a board brief Ed25519 DSSE v1 envelope offline using only the public key. */
function verifyBoardAuditBriefDsse(envelope, publicKeyPem) {
  const fail = (reason) => ({ ok: false, status: 'invalid', reason });
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail('Invalid DSSE envelope or payloadType');
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return fail('Missing canonical base64 payload or signatures');
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail('Trusted key must be ed25519');
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key PEM: ${err.message}`); }
  const matching = envelope.signatures.filter((s) => s && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail('No signature entry matches trusted public key');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  if (!matching.some((s) => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) {
    return fail('Ed25519 signature verification failed');
  }
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  if (statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== BOARD_BRIEF_PREDICATE_TYPE) {
    return fail('Unexpected in-toto statement type or predicateType');
  }
  return { ok: true, status: 'verified', keyId: expectedKeyId, statement };
}

/** Build the executive board audit brief in memory from a multi-repo evidence directory. */
function buildBoardAuditBrief(reposDir, opts = {}) {
  const title = typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : 'GateTest Sovereign Executive Board Brief';
  const org = typeof opts.org === 'string' && opts.org.trim() ? opts.org.trim() : 'Sovereign Enterprise Portfolio';
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.trim() ? opts.generatedAt.trim() : new Date().toISOString();
  const privateKeyPem = resolvePrivateKeyPem(opts);
  const collected = collectPortalRepos(reposDir, opts);
  const totalRepos = collected.repos.length;
  const passed = collected.repos.filter((r) => r.verdict === 'PASSED').length;
  const blocked = collected.repos.filter((r) => r.verdict === 'BLOCKED').length;
  const advisory = collected.repos.filter((r) => r.verdict === 'ADVISORY').length;
  const notChecked = collected.repos.filter((r) => r.verdict === 'NOT CHECKED').length;
  const verifiedSignatures = collected.repos.filter((r) => r.attestationVerified).length;
  const craVerified = collected.repos.filter((r) => r.craVerified).length;
  const summary = {
    totalRepos, passed, blocked, advisory, notChecked,
    skippedEntries: collected.notChecked.length, verifiedSignatures, craVerified,
    signatureCoveragePct: totalRepos > 0 ? Math.round((verifiedSignatures / totalRepos) * 100) : 0,
    craCoveragePct: totalRepos > 0 ? Math.round((craVerified / totalRepos) * 100) : 0,
    aiActDossiers: collected.repos.filter((r) => r.aiActPresent).length,
    totalSbomComponents: collected.repos.reduce((sum, r) => sum + (Number(r.sbomCount) || 0), 0),
    totalAibomComponents: collected.repos.reduce((sum, r) => sum + (Number(r.aibomCount) || 0), 0),
    totalFindings: collected.repos.reduce((sum, r) => sum + (Number(r.findingCount) || 0), 0),
  };
  const grade = computePortfolioGrade(summary);
  const verdict = derivePortfolioVerdict(collected.ok, summary);
  const repos = collected.repos.map(({ evidence: _e, compliance: _c, ...rest }) => rest);
  const gaps = collectGaps(repos, collected.notChecked, collected.reason);
  const briefDigestSha256 = crypto.createHash('sha256').update(canonicalJson({
    schemaVersion: 1, title, org, verdict, grade, summary,
    repos: repos.map((r) => ({ slug: r.slug, verdict: r.verdict, digestSha256: r.digestSha256 })),
    notChecked: collected.notChecked,
  }), 'utf8').digest('hex');
  const signed = privateKeyPem ? signBriefDsse({
    schemaVersion: 1, title, org, generatedAt, verdict, grade, briefDigestSha256, summary, repos, notChecked: collected.notChecked, gaps,
  }, privateKeyPem) : null;
  const brief = {
    schemaVersion: 1, ok: collected.ok, reason: collected.reason, title, org, generatedAt,
    verdict, grade, briefDigestSha256, summary: { ...summary, grade, verdict },
    repos, notChecked: collected.notChecked, gaps,
    signed: Boolean(signed), signingKeyId: signed ? signed.keyid : null, dsse: signed ? signed.dsse : null,
  };
  brief.markdownBrief = renderMarkdownBrief(brief);
  brief.htmlBrief = renderHtmlBrief(brief);
  return brief;
}

function ensureDirNoFollow(dirPath, label) {
  const existing = assertNotSymlink(dirPath, label);
  if (existing && !existing.isDirectory()) throw new Error(`${label} exists and is not a directory: ${dirPath}`);
  if (!existing) fs.mkdirSync(dirPath, { recursive: true, mode: 0o755 });
  const verified = assertNotSymlink(dirPath, label);
  if (!verified || !verified.isDirectory()) throw new Error(`${label} could not be verified as a regular directory: ${dirPath}`);
  return fs.realpathSync(dirPath);
}

function writeFileAtomicNoFollow(realRoot, destPath, content, label) {
  assertNotSymlink(destPath, label);
  const realParent = fs.realpathSync(path.dirname(destPath));
  if (!isContainedPath(realRoot, realParent)) throw new Error(`Destination escapes outDir containment for ${label}: ${destPath}`);
  const tmpPath = path.join(realParent, `.board-brief-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmpPath, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o644);
  try {
    fs.writeFileSync(fd, Buffer.from(content, 'utf8'));
    fs.fsyncSync(fd);
  } catch (err) {
    fs.closeSync(fd);
    try { fs.unlinkSync(tmpPath); } catch (unlinkErr) { throw new Error(`Write failed (${err.message}); cleanup failed (${unlinkErr.message})`); }
    throw err;
  }
  fs.closeSync(fd);
  assertNotSymlink(destPath, label);
  fs.renameSync(tmpPath, destPath);
  return destPath;
}

/** Atomically write board-brief.html, .md, .json, and optional .dsse.json, refusing all symlinks. */
function writeBoardAuditBrief(brief, outDir) {
  if (!brief || typeof brief !== 'object' || typeof brief.htmlBrief !== 'string' || typeof brief.markdownBrief !== 'string') {
    throw new TypeError('A built board audit brief object is required');
  }
  if (typeof outDir !== 'string' || !outDir.trim()) throw new Error('outDir is required');
  const resolvedOut = path.resolve(outDir.trim());
  assertNotSymlink(resolvedOut, 'outDir');
  const realOutDir = ensureDirNoFollow(resolvedOut, 'outDir');
  const write = (name, body) => writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, name), body, name);
  const { htmlBrief: _h, markdownBrief: _m, dsse, ...jsonPayload } = brief;
  const htmlPath = write('board-brief.html', brief.htmlBrief);
  const markdownPath = write('board-brief.md', brief.markdownBrief);
  const jsonPath = write('board-brief.json', `${JSON.stringify(jsonPayload, null, 2)}\n`);
  const dssePath = dsse ? write('board-brief.dsse.json', `${JSON.stringify(dsse, null, 2)}\n`) : null;
  const writtenFiles = dssePath ? [htmlPath, markdownPath, jsonPath, dssePath] : [htmlPath, markdownPath, jsonPath];
  return { outDir: realOutDir, htmlPath, markdownPath, jsonPath, dssePath, writtenFiles };
}

module.exports = {
  BOARD_BRIEF_PREDICATE_TYPE, computePortfolioGrade, buildBoardAuditBrief, writeBoardAuditBrief, verifyBoardAuditBriefDsse,
};
