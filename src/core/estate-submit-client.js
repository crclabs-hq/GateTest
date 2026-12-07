'use strict';

/**
 * ADR-027 Daily Estate Full Scan — fail-closed signed submission client (GT-F.240).
 * Refuses offline mode, unsafe/credentialed URLs, missing token/signing key, non-full
 * reports, missing commit SHAs, or oversize payloads BEFORE any network egress.
 */

const fs = require('node:fs');
const path = require('node:path');
const { normalizeRepo, normalizeSha, MAX_REPORT_BYTES, SUBMIT_FAILURE_EXIT_CODE, formatSubmitFailure, verifyEstateReportSubmission } = require('./estate-daily-intake');
const { signReport, readGitHeadSha, MIN_SIGNING_KEY_LENGTH } = require('./report-provenance');
const { isOffline } = require('./offline');
const { redactForLog } = require('./redact');
const { resolveSiteUrl } = require('./site-url');
const { buildJsonReport } = require('../reporters/json-reporter');

const DEFAULT_INTAKE_PATH = '/api/estate/intake';
const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 120_000;
const MAX_GIT_CONFIG_BYTES = 256 * 1024;
const TOKEN_VALUE_RE = /^[\x21-\x7e]{8,512}$/;
const SAFE_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

const pathPrefix = (d) => (d.endsWith(path.sep) ? d : d + path.sep);
const safeRealDir = (p) => { const s = fs.lstatSync(p); return !s.isSymbolicLink() && s.isDirectory() ? fs.realpathSync(p) : null; };

function readSafeFile(filePath, rootReal, maxBytes) {
  try {
    const st = fs.lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) return null;
    const real = fs.realpathSync(filePath);
    return real.startsWith(pathPrefix(rootReal)) ? fs.readFileSync(real, 'utf8') : null;
  } catch { return null; } // error-ok — unreadable or missing git metadata falls back cleanly
}

/** Parse `<owner>/<repo>` from https/http/ssh/SCP git remote URLs. */
function parseRepoFromRemoteUrl(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  const trimmed = rawUrl.trim().replace(/\.git$/i, '');
  const scp = /^[^@\s/]+@[^:\s/]+:(.+)$/.exec(trimmed);
  if (scp) {
    const segs = scp[1].replace(/^\/+/, '').split('/').filter(Boolean);
    return segs.length >= 2 ? normalizeRepo(`${segs[segs.length - 2]}/${segs[segs.length - 1]}`) : '';
  }
  try {
    const segs = new URL(trimmed).pathname.replace(/^\/+/, '').split('/').filter(Boolean);
    return segs.length >= 2 ? normalizeRepo(`${segs[segs.length - 2]}/${segs[segs.length - 1]}`) : '';
  } catch { return ''; } // error-ok — unparsable remote URL returns empty slug
}

/** Read `[remote "origin"] url` from `.git/config` safely without spawning git. */
function inferRepoFromGitConfig(projectRoot) {
  if (!projectRoot || typeof projectRoot !== 'string') return '';
  try {
    const rootReal = fs.realpathSync(projectRoot);
    const gitPath = path.join(rootReal, '.git');
    const st = fs.lstatSync(gitPath);
    if (st.isSymbolicLink()) return '';
    let gitReal = null;
    if (st.isFile()) {
      const m = /^gitdir:\s*(.+)$/m.exec(readSafeFile(gitPath, rootReal, 4096) || '');
      gitReal = m ? safeRealDir(path.resolve(rootReal, m[1].trim())) : null;
    } else if (st.isDirectory()) {
      const real = fs.realpathSync(gitPath);
      gitReal = real.startsWith(pathPrefix(rootReal)) ? real : null;
    }
    if (!gitReal) return '';
    const commonRaw = readSafeFile(path.join(gitReal, 'commondir'), gitReal, 4096);
    const commonReal = commonRaw && commonRaw.trim() ? safeRealDir(path.resolve(gitReal, commonRaw.trim())) : gitReal;
    const cfg = commonReal ? readSafeFile(path.join(commonReal, 'config'), commonReal, MAX_GIT_CONFIG_BYTES) : null;
    if (!cfg) return '';
    let inOrigin = false;
    for (const rawLine of cfg.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line[0] === '#' || line[0] === ';') continue;
      if (line[0] === '[') { inOrigin = /^\[\s*remote\s+"origin"\s*\]$/i.test(line); continue; }
      if (inOrigin) {
        const m = /^url\s*=\s*(.+)$/i.exec(line);
        if (m) return parseRepoFromRemoteUrl(m[1]);
      }
    }
    return '';
  } catch { return ''; } // error-ok — non-git or inaccessible repo falls back to env
}

function resolveSubmitRepo({ repo, projectRoot, env = process.env }) {
  if (repo !== undefined && repo !== null && String(repo).trim() !== '') {
    const norm = normalizeRepo(repo);
    return norm ? { ok: true, repo: norm } : { ok: false, code: 'invalid-repo', detail: 'invalid --submit-repo slug (expected owner/repo)' };
  }
  const envRepo = typeof env.GATETEST_ESTATE_REPO === 'string' ? env.GATETEST_ESTATE_REPO.trim() : '';
  if (envRepo) {
    const norm = normalizeRepo(envRepo);
    return norm ? { ok: true, repo: norm } : { ok: false, code: 'invalid-repo', detail: 'invalid GATETEST_ESTATE_REPO slug (expected owner/repo)' };
  }
  const inferred = inferRepoFromGitConfig(projectRoot) || normalizeRepo(env.GITHUB_REPOSITORY);
  if (inferred) return { ok: true, repo: inferred };
  return { ok: false, code: 'missing-repo', detail: 'repository slug required (--submit-repo, GATETEST_ESTATE_REPO, git origin, or GITHUB_REPOSITORY)' };
}

function validateEndpointUrl(rawUrl, explicitOverride) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return { ok: false, code: 'invalid-url', detail: 'submit endpoint URL is empty' };
  let parsed;
  try { parsed = new URL(rawUrl.trim()); } catch { return { ok: false, code: 'invalid-url', detail: 'submit endpoint URL is malformed' }; }
  if (parsed.username || parsed.password) return { ok: false, code: 'invalid-url', detail: 'submit endpoint URL must not contain embedded credentials' };
  if (parsed.protocol === 'https:') return { ok: true, url: parsed.toString() };
  if (parsed.protocol === 'http:') {
    if (explicitOverride && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase())) return { ok: true, url: parsed.toString() };
    return { ok: false, code: 'invalid-url', detail: 'submit endpoint URL must use https (http allowed only for explicit localhost/127.0.0.1)' };
  }
  return { ok: false, code: 'invalid-url', detail: `unsupported submit endpoint protocol "${parsed.protocol}"` };
}

function scrubMessage(text, secrets = []) {
  let out = String(text || '').replace(/[\r\n]+/g, ' ');
  for (const s of secrets) if (typeof s === 'string' && s.length >= 6) out = out.split(s).join('[REDACTED]');
  return redactForLog(out, 500);
}

function makeFailure(code, rawError, { statusCode = null, accepted = false, secrets = [] } = {}) {
  const formatted = formatSubmitFailure(
    statusCode !== null ? { accepted, statusCode, code, detail: typeof rawError === 'string' ? rawError : undefined } : rawError
  );
  return { ok: false, accepted: false, exitCode: SUBMIT_FAILURE_EXIT_CODE, statusCode, code, message: scrubMessage(formatted.message, secrets) };
}

function sanitizeAcceptedId(id, secrets = []) {
  if (id === undefined || id === null) return null;
  if (typeof id === 'number') return Number.isFinite(id) ? id : 'redacted';
  return typeof id === 'string' && SAFE_ID_RE.test(id) ? scrubMessage(id, secrets) : 'redacted';
}

function formatAcceptedLine(data, repo, commitSha, secrets = []) {
  const safeId = sanitizeAcceptedId(data && data.id, secrets);
  const idPart = safeId !== null ? ` id=${safeId}` : '';
  return scrubMessage(`${data && data.duplicate === true ? 'SUBMIT: DUPLICATE' : 'SUBMIT: ACCEPTED'}${idPart} repo=${repo} sha=${commitSha}`, secrets);
}

/** Submit a signed full GateTest report to the ADR-027 estate intake endpoint (fail-closed). */
async function submitEstateReport(opts = {}) {
  const env = opts.env || process.env;
  const secrets = [];
  if (opts.offline === true || isOffline(env)) return makeFailure('offline', 'offline mode enabled — submission refused');

  const explicitUrl = (typeof opts.endpointUrl === 'string' && opts.endpointUrl.trim())
    || (typeof env.GATETEST_ESTATE_INTAKE_URL === 'string' && env.GATETEST_ESTATE_INTAKE_URL.trim()) || '';
  const urlCheck = validateEndpointUrl(explicitUrl || `${resolveSiteUrl(env)}${DEFAULT_INTAKE_PATH}`, Boolean(explicitUrl));
  if (!urlCheck.ok) return makeFailure(urlCheck.code, urlCheck.detail);

  const token = (typeof opts.token === 'string' ? opts.token : env.GATETEST_ESTATE_INTAKE_TOKEN || '').trim();
  if (token) secrets.push(token);
  if (!token || !TOKEN_VALUE_RE.test(token)) return makeFailure('missing-token', 'GATETEST_ESTATE_INTAKE_TOKEN is required (valid single-line bearer token)', { secrets });

  const signingKey = typeof opts.signingKey === 'string' ? opts.signingKey : (env.GATETEST_REPORT_SIGNING_KEY || '');
  if (signingKey) secrets.push(signingKey);
  if (signingKey.length < MIN_SIGNING_KEY_LENGTH) return makeFailure('missing-signing-key', `GATETEST_REPORT_SIGNING_KEY is required (minimum ${MIN_SIGNING_KEY_LENGTH} characters)`, { secrets });

  const repoCheck = resolveSubmitRepo({ repo: opts.repo, projectRoot: opts.projectRoot, env });
  if (!repoCheck.ok) return makeFailure(repoCheck.code, repoCheck.detail, { secrets });

  const baseReport = opts.report || (opts.summary ? buildJsonReport(opts.summary, { projectRoot: opts.projectRoot, env: { ...env, GATETEST_REPORT_SIGNING_KEY: signingKey } }) : null);
  if (!baseReport || typeof baseReport !== 'object' || Array.isArray(baseReport) || !baseReport.provenance || typeof baseReport.provenance !== 'object') {
    return makeFailure('invalid-report', 'valid GateTest report with provenance is required', { secrets });
  }
  const suite = String((baseReport.provenance.scope && baseReport.provenance.scope.suite) || baseReport.provenance.suite || '').trim().toLowerCase();
  if (suite !== 'full') return makeFailure('not-full', `estate intake requires --suite full (got "${suite || 'none'}")`, { secrets });

  const hasExplicitSha = opts.commitSha !== undefined && opts.commitSha !== null && String(opts.commitSha).trim() !== '';
  const explicitSha = hasExplicitSha ? normalizeSha(opts.commitSha) : null;
  if (hasExplicitSha && !explicitSha) return makeFailure('invalid-commit', 'invalid commit SHA supplied for submission', { secrets });
  const provSha = normalizeSha((baseReport.provenance.git && baseReport.provenance.git.commit) || (baseReport.provenance.repo && baseReport.provenance.repo.commit));
  if (explicitSha && provSha && explicitSha !== provSha) return makeFailure('commit-mismatch', 'claimed commit SHA does not match report provenance commit', { secrets });
  const commitSha = explicitSha || provSha || readGitHeadSha(opts.projectRoot) || null;
  if (!commitSha) return makeFailure('missing-commit', 'valid git commit SHA required in provenance or commitSha', { secrets });

  const reportToSign = provSha ? baseReport : { ...baseReport, provenance: { ...baseReport.provenance, git: { ...(baseReport.provenance.git || {}), commit: commitSha } } };
  const signedReport = signReport(reportToSign, signingKey);
  const body = JSON.stringify(signedReport);
  const bytes = Buffer.byteLength(body, 'utf8');
  if (bytes > MAX_REPORT_BYTES) return makeFailure('too-large', `report payload (${bytes} bytes) exceeds maximum ${MAX_REPORT_BYTES} bytes`, { secrets });
  const precheck = verifyEstateReportSubmission({ repo: repoCheck.repo, tokenRepo: repoCheck.repo, signingKey, payloadBytes: bytes, report: JSON.parse(body), commitSha });
  if (!precheck.ok || !precheck.accepted) return makeFailure(precheck.code || 'invalid-report', precheck.detail || 'report failed local intake verification', { secrets });

  const doFetch = typeof opts.fetchImpl === 'function' ? opts.fetchImpl : (typeof globalThis.fetch === 'function' ? globalThis.fetch : null);
  if (!doFetch) return makeFailure('no-fetch', 'fetch implementation unavailable', { secrets });
  const timeoutMs = typeof opts.timeoutMs === 'number' && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.min(Math.floor(opts.timeoutMs), MAX_TIMEOUT_MS) : DEFAULT_TIMEOUT_MS;

  try {
    const res = await doFetch(urlCheck.url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
        'X-GateTest-Repo': repoCheck.repo,
        'X-GateTest-Commit': commitSha,
      },
      body,
    });
    let data = null;
    try { data = await res.json(); } catch { data = null; } // error-ok — non-JSON body handled below
    if (res.status >= 200 && res.status < 300 && data && data.accepted === true) {
      return { ok: true, statusCode: res.status, accepted: true, duplicate: Boolean(data.duplicate), id: sanitizeAcceptedId(data.id, secrets), record: data.record || null, message: formatAcceptedLine(data, repoCheck.repo, commitSha, secrets) };
    }
    const code = (data && (data.code || data.reason)) || `http-${res.status}`;
    const detail = (data && (data.detail || data.message)) || (res.status >= 200 && res.status < 300 ? 'intake did not confirm accepted: true' : '');
    return makeFailure(code, detail, { statusCode: res.status, accepted: false, secrets });
  } catch (err) {
    return makeFailure(err && err.name === 'TimeoutError' ? 'timeout' : 'network-error', err, { secrets });
  }
}

/** CLI adapter invoked from bin/gatetest.js when `--submit` is passed. */
async function submitCliScanReport(summary, { projectRoot, args = {}, exitCode = 0, jsonMode = false, env = process.env, stderr = process.stderr, stdout = process.stdout } = {}) {
  const result = await submitEstateReport({
    summary,
    projectRoot,
    repo: args.submitRepo,
    endpointUrl: args.submitUrl,
    offline: Boolean(args.offline || args.sovereign),
    env,
  });
  const stream = !result.ok || jsonMode ? stderr : stdout;
  await new Promise((resolve) => stream.write(`${result.message}\n`, resolve));
  return { ...result, exitCode: !result.ok && exitCode === 0 ? SUBMIT_FAILURE_EXIT_CODE : exitCode };
}

module.exports = {
  DEFAULT_INTAKE_PATH,
  DEFAULT_TIMEOUT_MS,
  parseRepoFromRemoteUrl,
  inferRepoFromGitConfig,
  resolveSubmitRepo,
  validateEndpointUrl,
  submitEstateReport,
  submitCliScanReport,
};
