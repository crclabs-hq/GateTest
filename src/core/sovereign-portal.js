'use strict';

/**
 * Sovereign Multi-Repo Static Compliance Portal Generator.
 * Zero-dependency, zero-JS, zero-egress static HTML generator for hosting
 * offline-verified multi-repository GateTest evidence on any internal HTTPS host.
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { escapeHtml, canonicalJson, loadEvidence, renderDashboardHtml } = require('./sovereign-console');
const { loadComplianceEvidence } = require('./sovereign-console-compliance');
const { sanitizeColor } = require('./template-escape');

const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_KEY_BYTES = 64 * 1024;
const SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const PORTAL_CSP = "default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; font-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

const isContainedPath = (realRoot, realTarget) => {
  const prefix = realRoot.endsWith(path.sep) ? realRoot : `${realRoot}${path.sep}`;
  return realTarget === realRoot || realTarget.startsWith(prefix);
};

/** Strict slug validation: refuses traversal, separators, control chars, and non-lowercase names. */
function sanitizeRepoSlug(name) {
  if (typeof name !== 'string' || !name) return null;
  if (name.includes('..') || name.includes('/') || name.includes('\\') || name.includes('\0')) return null;
  return SLUG_RE.test(name) ? name : null;
}

function makeSymlinkError(label, targetPath) {
  const err = new Error(`Symlink refused by O_NOFOLLOW for ${label}: ${targetPath}`);
  err.code = 'ELOOP';
  return err;
}

function assertNotSymlink(targetPath, label) {
  let st;
  try { st = fs.lstatSync(targetPath); } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
  if (st.isSymbolicLink()) throw makeSymlinkError(label, targetPath);
  return st;
}

/** Read a regular file with O_NOFOLLOW and size cap. */
function readRegularFileNoFollow(filePath, label, maxBytes = MAX_KEY_BYTES) {
  const resolved = path.resolve(String(filePath));
  let fd;
  try { fd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw makeSymlinkError(label, resolved);
    throw err;
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) { const err = new Error(`${label} must be a regular file: ${resolved}`); err.code = 'EINVAL'; throw err; }
    if (stat.size > maxBytes) { const err = new Error(`${label} exceeds size ceiling (${stat.size} > ${maxBytes} bytes)`); err.code = 'EFBIG'; throw err; }
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readRepoPublicKey(realRepoDir, fallbackPem) {
  const candidate = path.join(realRepoDir, 'public.pem');
  let fd;
  try { fd = fs.openSync(candidate, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    if (err && err.code === 'ENOENT') return { pem: fallbackPem, source: fallbackPem ? 'shared' : 'none', refused: null };
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { pem: null, source: 'refused', refused: { file: 'public.pem', reason: 'symlink refused by O_NOFOLLOW (public.pem)' } };
    return { pem: null, source: 'refused', refused: { file: 'public.pem', reason: `open failed: ${err.code || err.message}` } };
  }
  try {
    const stat = fs.fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_KEY_BYTES) return { pem: null, source: 'refused', refused: { file: 'public.pem', reason: 'public.pem must be a regular file within 64 KB' } };
    const realFile = fs.realpathSync(candidate);
    if (!isContainedPath(realRepoDir, realFile)) return { pem: null, source: 'refused', refused: { file: 'public.pem', reason: 'public.pem escapes repository directory' } };
    const pem = fs.readFileSync(fd, 'utf8').trim();
    return { pem: pem || fallbackPem, source: pem ? 'repo' : (fallbackPem ? 'shared' : 'none'), refused: null };
  } finally {
    fs.closeSync(fd);
  }
}

function deriveRepoVerdict(ev, compliance, extraRefusals) {
  if (extraRefusals.length > 0 || ev.refusedFiles.length > 0 || compliance.refusedFiles.length > 0) return 'BLOCKED';
  const attStatus = ev.attestation && ev.attestation.status;
  if (attStatus === 'INVALID' || attStatus === 'REVOKED' || attStatus === 'BLOCKED') return 'BLOCKED';
  if (ev.verdict === 'BLOCKED' || compliance.overallStatus === 'BLOCKED') return 'BLOCKED';
  if (ev.verdict === 'NOT CHECKED') return 'NOT CHECKED';
  if (ev.verdict === 'ADVISORY' || compliance.overallStatus === 'ADVISORY') return 'ADVISORY';
  return ev.verdict === 'PASSED' ? 'PASSED' : 'NOT CHECKED';
}

function computeRepoDigest(slug, verdict, ev, compliance, refusedFiles) {
  const payload = {
    slug, verdict, timestamp: ev.timestamp || null, attestation: ev.attestation, sbom: ev.sbom, aibom: ev.aibom,
    invariants: ev.invariants, findingCount: ev.findingCount, findings: ev.findings, refusedFiles,
    compliance: {
      overallStatus: compliance.overallStatus, craAnnex: compliance.craAnnex, euAiAct: compliance.euAiAct,
      executiveScorecard: compliance.executiveScorecard, attestationLedger: compliance.attestationLedger, refusedFiles: compliance.refusedFiles,
    },
  };
  return crypto.createHash('sha256').update(canonicalJson(payload), 'utf8').digest('hex');
}

function resolveSharedPublicKey(opts) {
  if (typeof opts.publicKeyPem === 'string' && opts.publicKeyPem.trim()) return opts.publicKeyPem.trim();
  if (typeof opts.publicKeyPath === 'string' && opts.publicKeyPath.trim()) {
    return readRegularFileNoFollow(opts.publicKeyPath.trim(), 'publicKeyPath', MAX_KEY_BYTES).trim();
  }
  return null;
}

/** Enumerate and offline-verify all immediate repository subdirectories under `reposDir`. */
function collectPortalRepos(reposDir, opts = {}) {
  const sharedPublicKeyPem = resolveSharedPublicKey(opts);
  if (typeof reposDir !== 'string' || !reposDir.trim()) {
    return { ok: false, reposDir: null, reason: 'repos-dir is required', repos: [], notChecked: [{ name: '.', reason: 'repos-dir is required' }] };
  }
  const resolvedInput = path.resolve(reposDir.trim());
  const rootLstat = assertNotSymlink(resolvedInput, 'reposDir');
  if (!rootLstat || !rootLstat.isDirectory()) {
    const reason = !rootLstat ? `repos-dir does not exist: ${resolvedInput}` : `repos-dir is not a directory: ${resolvedInput}`;
    return { ok: false, reposDir: resolvedInput, reason, repos: [], notChecked: [{ name: path.basename(resolvedInput) || '.', reason }] };
  }

  const realReposDir = fs.realpathSync(resolvedInput);
  const entries = fs.readdirSync(realReposDir, { withFileTypes: true })
    .sort((a, b) => (a.name < b.name ? -1 : (a.name > b.name ? 1 : 0)));
  const repos = [];
  const notChecked = [];

  for (const entry of entries) {
    const name = entry.name;
    if (entry.isSymbolicLink()) { notChecked.push({ name, reason: 'symlinked entry refused inside repos-dir' }); continue; }
    if (!entry.isDirectory()) continue;
    const slug = sanitizeRepoSlug(name);
    if (!slug) { notChecked.push({ name, reason: 'invalid repository slug refused (must match ^[a-z0-9][a-z0-9._-]{0,63}$ without "..")' }); continue; }

    const candidateDir = path.join(realReposDir, slug);
    let candStat;
    try { candStat = fs.lstatSync(candidateDir); } catch (err) {
      notChecked.push({ name: slug, reason: `lstat failed: ${err.code || err.message}` });
      continue;
    }
    if (candStat.isSymbolicLink() || !candStat.isDirectory()) {
      notChecked.push({ name: slug, reason: 'symlinked or non-directory repository refused' });
      continue;
    }

    let realRepoDir;
    try { realRepoDir = fs.realpathSync(candidateDir); } catch (err) {
      notChecked.push({ name: slug, reason: `realpath resolution failed: ${err.code || err.message}` });
      continue;
    }
    if (!isContainedPath(realReposDir, realRepoDir) || realRepoDir === realReposDir) {
      notChecked.push({ name: slug, reason: 'repository realpath escapes repos-dir containment' });
      continue;
    }

    const keyInfo = readRepoPublicKey(realRepoDir, sharedPublicKeyPem);
    const extraRefusals = keyInfo.refused ? [keyInfo.refused] : [];
    const ev = loadEvidence(realRepoDir, keyInfo.pem, opts.trustBundleOpts || null);
    const compliance = loadComplianceEvidence(realRepoDir, keyInfo.pem);
    const refusedFiles = [...ev.refusedFiles, ...extraRefusals];
    const verdict = deriveRepoVerdict(ev, compliance, extraRefusals);
    const digestSha256 = computeRepoDigest(slug, verdict, ev, compliance, refusedFiles);

    repos.push({
      slug, verdict, timestamp: ev.timestamp || null, digestSha256, keySource: keyInfo.source,
      attestationStatus: ev.attestation.status, attestationVerified: Boolean(ev.attestation.verified),
      sbomCount: ev.sbom.componentCount, aibomCount: ev.aibom.componentCount, findingCount: ev.findingCount,
      craStatus: compliance.craAnnex.status, craVerified: Boolean(compliance.craAnnex.verified),
      aiActStatus: compliance.euAiAct.status, aiActPresent: compliance.euAiAct.signatureStatus !== 'missing',
      fleetStatus: compliance.executiveScorecard.status, ledgerStatus: compliance.attestationLedger.status,
      href: `./repos/${slug}/index.html`, refusedFiles, evidence: ev, compliance,
    });
  }
  return { ok: true, reposDir: realReposDir, reason: null, repos, notChecked };
}

const verdictColor = (v) => (v === 'PASSED' ? '#22c55e' : (v === 'BLOCKED' ? '#ef4444' : (v === 'ADVISORY' ? '#f59e0b' : '#94a3b8')));

function renderRepoPageHtml(repo, portalTitle) {
  let html = renderDashboardHtml({
    ...repo.evidence, verdict: repo.verdict, evidenceDir: `portal://${repo.slug}`, refusedFiles: repo.refusedFiles,
  }, repo.compliance);
  html = html.replace('<meta charset="utf-8">', `<meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PORTAL_CSP}">`);
  html = html.replace('<title>GateTest Sovereign Audit Console</title>', `<title>${escapeHtml(repo.slug)} — ${escapeHtml(portalTitle)}</title>`);
  html = html.replace('Loopback-Only · Zero-Egress · Read-Only · Evidence:', 'Static Sovereign Portal · Zero-JS · Zero-Egress · Repository:');
  const nav = `<nav style="display:flex;justify-content:space-between;align-items:center;margin-bottom:20px;padding:10px 14px;background:#0f172a;border:1px solid #1e293b;border-radius:8px;font-size:13px">`
    + `<a href="../../index.html" style="color:#38bdf8;text-decoration:none;font-weight:600">&larr; Back to Compliance Portal</a>`
    + `<span class="muted">SHA-256: <code>${escapeHtml(repo.digestSha256.slice(0, 16))}</code></span></nav>`;
  return html.replace('<main>', `<main>${nav}`);
}

/** Render zero-JS executive dark-mode static index.html for the multi-repo portal. */
function renderPortalIndexHtml(portalData) {
  const title = portalData.title || 'GateTest Sovereign Compliance Portal';
  const tone = verdictColor(portalData.verdict);
  const s = portalData.summary || {};
  const repos = Array.isArray(portalData.repos) ? portalData.repos : [];
  const notChecked = Array.isArray(portalData.notChecked) ? portalData.notChecked : [];

  const repoRows = repos.length === 0
    ? '<tr><td colspan="7" class="muted">No verified repository evidence bundles discovered (NOT CHECKED).</td></tr>'
    : repos.map((r) => {
      const rTone = verdictColor(r.verdict);
      return `<tr><td><a href="./repos/${escapeHtml(r.slug)}/index.html" class="repo-link">${escapeHtml(r.slug)}</a><div class="muted"><code>${escapeHtml(r.digestSha256.slice(0, 12))}</code></div></td>`
        + `<td><span class="pill" style="border-color:${sanitizeColor(rTone)};color:${sanitizeColor(rTone)}">${escapeHtml(r.verdict)}</span></td>`
        + `<td>${escapeHtml(r.attestationStatus)}</td>`
        + `<td>${escapeHtml(r.sbomCount)} SBOM · ${escapeHtml(r.aibomCount)} AIBOM</td>`
        + `<td>CRA: ${escapeHtml(r.craStatus)} · AI Act: ${escapeHtml(r.aiActStatus)} · Fleet: ${escapeHtml(r.fleetStatus)}</td>`
        + `<td>${escapeHtml(r.findingCount)}</td>`
        + `<td><a href="./repos/${escapeHtml(r.slug)}/index.html" class="repo-link">Inspect &rarr;</a></td></tr>`;
    }).join('');

  const skippedSection = notChecked.length === 0 ? ''
    : `<section style="margin-top:28px"><div class="label">Not Checked &amp; Refused Entries (${escapeHtml(notChecked.length)})</div>`
      + `<table><thead><tr><th>Entry</th><th>Status</th><th>Reason</th></tr></thead><tbody>`
      + notChecked.map((i) => `<tr><td><code>${escapeHtml(i.name)}</code></td><td><span class="pill" style="border-color:#94a3b8;color:#94a3b8">NOT CHECKED</span></td><td>${escapeHtml(i.reason)}</td></tr>`).join('')
      + '</tbody></table></section>';

  return `<!DOCTYPE html>
<html lang="en"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${PORTAL_CSP}"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title>
<style>
  :root{color-scheme:dark}body{margin:0;font-family:ui-sans-serif,system-ui,-apple-system,sans-serif;background:#0b1120;color:#e2e8f0}
  main{max-width:1200px;margin:0 auto;padding:32px 24px 56px}header{display:flex;justify-content:space-between;align-items:baseline;border-bottom:1px solid #1e293b;padding-bottom:16px;margin-bottom:24px;gap:16px;flex-wrap:wrap}
  h1{margin:0;font-size:24px}.badge{display:inline-block;padding:6px 14px;border-radius:999px;font-weight:700;font-size:13px;background:#1e293b;border:1px solid ${sanitizeColor(tone)};color:${sanitizeColor(tone)}}
  .pill{display:inline-block;padding:3px 10px;border-radius:999px;font-weight:600;font-size:12px;background:#0f172a;border:1px solid #475569}
  .grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(200px,1fr));gap:14px;margin-bottom:24px}.card{background:#111827;border:1px solid #1f2937;border-radius:10px;padding:16px}
  .label{font-size:12px;text-transform:uppercase;letter-spacing:.06em;color:#94a3b8;margin-bottom:8px}.val{font-size:22px;font-weight:700;margin-bottom:4px}.muted{color:#94a3b8;font-size:13px}
  table{width:100%;border-collapse:collapse;background:#111827;border:1px solid #1f2937;border-radius:10px;overflow:hidden}
  th,td{text-align:left;padding:12px 14px;border-bottom:1px solid #1f2937;font-size:13px;vertical-align:top}th{background:#0f172a;color:#cbd5e1;font-size:12px;text-transform:uppercase}
  a.repo-link{color:#38bdf8;text-decoration:none;font-weight:600}a.repo-link:hover{text-decoration:underline}
  code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:12px;word-break:break-all}
</style></head><body><main>
  <header><div><h1>${escapeHtml(title)}</h1><div class="muted">Zero-JS Static HTTPS Portal · Zero-Egress · Offline Ed25519 Verified · Generated: ${escapeHtml(portalData.generatedAt || '')}</div></div><span class="badge">${escapeHtml(portalData.verdict)}</span></header>
  <section class="grid">
    <article class="card"><div class="label">Total Repos</div><div class="val">${escapeHtml(s.totalRepos || 0)}</div><div class="muted">${escapeHtml(s.advisory || 0)} advisory · ${escapeHtml(notChecked.length)} skipped</div></article>
    <article class="card"><div class="label">Passed</div><div class="val" style="color:#22c55e">${escapeHtml(s.passed || 0)}</div><div class="muted">Four-state verified</div></article>
    <article class="card"><div class="label">Blocked</div><div class="val" style="color:#ef4444">${escapeHtml(s.blocked || 0)}</div><div class="muted">Proven blocking or tampered</div></article>
    <article class="card"><div class="label">Not Checked</div><div class="val" style="color:#94a3b8">${escapeHtml(s.notChecked || 0)}</div><div class="muted">Missing artifacts or skipped</div></article>
    <article class="card"><div class="label">Verified Ed25519</div><div class="val">${escapeHtml(s.verifiedSignatures || 0)}</div><div class="muted">Offline DSSE / Ed25519</div></article>
    <article class="card"><div class="label">CRA Annex Verified</div><div class="val">${escapeHtml(s.craVerified || 0)}</div><div class="muted">Signed EU CRA dossiers</div></article>
    <article class="card"><div class="label">AI Act Dossiers</div><div class="val">${escapeHtml(s.aiActDossiers || 0)}</div><div class="muted">Conformity bundles present</div></article>
    <article class="card"><div class="label">Portal Digest SHA-256</div><div class="val" style="font-size:14px"><code>${escapeHtml(String(portalData.portalDigestSha256 || '').slice(0, 16))}</code></div><div class="muted" title="${escapeHtml(portalData.portalDigestSha256 || '')}"><code>${escapeHtml(portalData.portalDigestSha256 || '')}</code></div></article>
  </section>
  <section><div class="label">Repository Compliance Matrix</div>
    <table><thead><tr><th>Repository</th><th>Verdict</th><th>Ed25519 Signature</th><th>SBOM / AIBOM</th><th>CRA / AI Act / Fleet</th><th>Findings</th><th>Report</th></tr></thead><tbody>${repoRows}</tbody></table>
  </section>
  ${skippedSection}
</main></body></html>`;
}

/** Build the full in-memory multi-repo compliance portal model and static HTML pages. */
function buildCompliancePortal(reposDir, opts = {}) {
  const title = typeof opts.title === 'string' && opts.title.trim() ? opts.title.trim() : 'GateTest Sovereign Compliance Portal';
  const generatedAt = typeof opts.generatedAt === 'string' && opts.generatedAt.trim() ? opts.generatedAt.trim() : new Date().toISOString();
  const collected = collectPortalRepos(reposDir, opts);
  const { repos, notChecked } = collected;
  const summary = {
    totalRepos: repos.length,
    passed: repos.filter((r) => r.verdict === 'PASSED').length,
    blocked: repos.filter((r) => r.verdict === 'BLOCKED').length,
    advisory: repos.filter((r) => r.verdict === 'ADVISORY').length,
    notChecked: repos.filter((r) => r.verdict === 'NOT CHECKED').length,
    skippedEntries: notChecked.length,
    verifiedSignatures: repos.filter((r) => r.attestationVerified).length,
    craVerified: repos.filter((r) => r.craVerified).length,
    aiActDossiers: repos.filter((r) => r.aiActPresent).length,
  };

  let verdict = 'NOT CHECKED';
  if (collected.ok && repos.length > 0) {
    if (summary.blocked > 0) verdict = 'BLOCKED';
    else if (summary.notChecked > 0 || notChecked.length > 0) verdict = 'NOT CHECKED';
    else if (summary.advisory > 0) verdict = 'ADVISORY';
    else verdict = 'PASSED';
  }

  const portalDigestSha256 = crypto.createHash('sha256').update(canonicalJson({
    schemaVersion: 1, title, verdict, summary,
    repos: repos.map((r) => ({ slug: r.slug, verdict: r.verdict, digestSha256: r.digestSha256 })),
    notChecked,
  }), 'utf8').digest('hex');

  const repoPages = {};
  for (const repo of repos) repoPages[repo.slug] = renderRepoPageHtml(repo, title);

  const portal = { schemaVersion: 1, ok: collected.ok, reason: collected.reason, verdict, generatedAt, title, portalDigestSha256, summary, repos, notChecked, repoPages };
  portal.indexHtml = renderPortalIndexHtml(portal);
  return portal;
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
  const tmpPath = path.join(realParent, `.portal-tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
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

/** Build and atomically write the static compliance portal to `outDir`, refusing all symlinks. */
function writeCompliancePortal(reposDir, outDir, opts = {}) {
  if (typeof outDir !== 'string' || !outDir.trim()) throw new Error('outDir is required');
  const resolvedOut = path.resolve(outDir.trim());
  assertNotSymlink(resolvedOut, 'outDir');
  const portal = buildCompliancePortal(reposDir, opts);
  const realOutDir = ensureDirNoFollow(resolvedOut, 'outDir');
  const reposOutDir = ensureDirNoFollow(path.join(realOutDir, 'repos'), 'outDir/repos');

  const writtenFiles = [];
  const indexPath = writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, 'index.html'), portal.indexHtml, 'index.html');
  writtenFiles.push(indexPath);

  for (const repo of portal.repos) {
    const repoOutDir = ensureDirNoFollow(path.join(reposOutDir, repo.slug), `repos/${repo.slug}`);
    writtenFiles.push(writeFileAtomicNoFollow(realOutDir, path.join(repoOutDir, 'index.html'), portal.repoPages[repo.slug], `repos/${repo.slug}/index.html`));
  }

  const manifest = {
    schemaVersion: portal.schemaVersion, ok: portal.ok, reason: portal.reason, verdict: portal.verdict,
    generatedAt: portal.generatedAt, title: portal.title, portalDigestSha256: portal.portalDigestSha256,
    summary: portal.summary, notChecked: portal.notChecked,
    repos: portal.repos.map(({ evidence: _e, compliance: _c, ...rest }) => rest),
  };
  const manifestPath = writeFileAtomicNoFollow(realOutDir, path.join(realOutDir, 'portal-manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'portal-manifest.json');
  writtenFiles.push(manifestPath);
  return { ...portal, outDir: realOutDir, indexPath, manifestPath, writtenFiles };
}

module.exports = {
  PORTAL_CSP, sanitizeRepoSlug, collectPortalRepos, renderPortalIndexHtml, buildCompliancePortal, writeCompliancePortal,
};
