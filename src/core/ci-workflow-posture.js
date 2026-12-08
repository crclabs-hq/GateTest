'use strict';

/**
 * Sovereign CI/CD Workflow & Pipeline Supply-Chain Posture Auditor.
 * Zero-dependency offline auditor for GitHub Actions, GitLab CI, Forgejo, and Merjax
 * workflows: SHA-256 digests, four-state honesty, SARIF 2.1.0 + Markdown, Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { readRegularFileNoFollow } = require('./safe-fs');

const CI_POSTURE_PREDICATE_TYPE = 'https://gatetest.io/schemas/ci-workflow-posture/v1';
const MAX_WORKFLOW_BYTES = 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA40_RE = /^[0-9a-f]{40}$/;
const DOCKER_PIN_RE = /^docker:\/\/[^\s@]+@sha256:[0-9a-f]{64}$/;
const CHECKOUT_RE = /^(?:actions\/checkout|[^/\s]+\/checkout)(?:@|$)/i;
const UNTRUSTED_HEAD_REF_RE = /\b(?:github\.event\.pull_request\.head\.(?:sha|ref)|github\.head_ref)\b/;
const UNTRUSTED_EXPR_RE = /\b(?:github\.event\.(?:issue\.(?:title|body)|pull_request\.(?:title|body)|comment\.body|head_commit\.message)|github\.head_ref)\b/;
const CURL_PIPE_SH_RE = /\bcurl\b[^|\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/(?:env\s+)?)?(?:ba|z|da|a)?sh\b/;
const WGET_PIPE_SH_RE = /\bwget\b[^|\n]*(?:-O\s*-|--output-document(?:=|\s+)-|-[a-zA-Z]*O\s*-)[^|\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/(?:env\s+)?)?(?:ba|z|da|a)?sh\b/;
const WORKFLOW_DIRS = Object.freeze([['.github/workflows', 'github'], ['.forgejo/workflows', 'forgejo'], ['.merjax/workflows', 'merjax'], ['.gluecron/workflows', 'gluecron']]); // retired-ok: legacy CI workflow directory still used on repo

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'ci:unpinned-action-ref': defRule('ci:unpinned-action-ref', 'UnpinnedActionRef', 'BLOCKED', 'Action or container ref is not pinned to an immutable digest', 'Pin uses: to a 40-char lowercase commit SHA or docker://image@sha256:<64-hex>.'),
  'ci:pull-request-target-head-checkout': defRule('ci:pull-request-target-head-checkout', 'PullRequestTargetHeadCheckout', 'BLOCKED', 'pull_request_target workflow checks out untrusted PR head ref', 'Use pull_request for untrusted builds or avoid checking out the PR head ref.'),
  'ci:workflow-script-injection': defRule('ci:workflow-script-injection', 'WorkflowScriptInjection', 'BLOCKED', 'Untrusted expression interpolated directly inside run: block', 'Pass untrusted expressions via env: and reference "$VAR" inside run:.'),
  'ci:write-all-permissions': defRule('ci:write-all-permissions', 'WriteAllPermissions', 'BLOCKED', 'Workflow or job grants unrestricted permissions: write-all', 'Replace permissions: write-all with explicit least-privilege scopes.'),
  'ci:unverified-curl-pipe-shell': defRule('ci:unverified-curl-pipe-shell', 'UnverifiedCurlPipeShell', 'BLOCKED', 'Pipeline pipes remote curl/wget stream directly into a shell', 'Download to disk, verify its SHA-256 digest offline, then execute.'),
  'ci:missing-explicit-permissions': defRule('ci:missing-explicit-permissions', 'MissingExplicitPermissions', 'ADVISORY', 'Workflow omits a top-level permissions declaration', 'Declare top-level permissions (e.g. contents: read) for least privilege.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const makeFinding = (ruleId, file, line, message) => ({ ruleId, severity: RULES[ruleId].severity, file, line, message, remediation: RULES[ruleId].remediation });
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};

function readTextSafe(filePath, opts = {}) {
  const o = opts && typeof opts === 'object' ? opts : {};
  let root;
  for (const k of ['rootReal', 'realRoot', 'rootDir']) if (Object.prototype.hasOwnProperty.call(o, k) && o[k] !== undefined) { root = o[k]; break; }
  const maxBytes = o.maxBytes !== undefined ? o.maxBytes : MAX_WORKFLOW_BYTES;
  const raw = typeof filePath === 'string' && filePath.trim() && !filePath.includes('\0') ? path.resolve(filePath) : filePath;
  const target = process.platform === 'darwin' && typeof raw === 'string' && /^\/(?:tmp|var|etc)\//.test(raw) ? `/private${raw}` : raw;
  const r = readRegularFileNoFollow(target, maxBytes, root === undefined ? null : (root === null ? '' : root));
  if (r.ok) return { ok: true, content: r.content, bytes: r.bytes, sha256: sha256Hex(r.buffer) };
  if (r.reason === 'symlink-refused') return { ok: false, code: 'SYMLINK_REJECTED', reason: 'Symlink rejected (O_NOFOLLOW)' };
  if (r.reason === 'not-regular-file') return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
  if (r.reason === 'file-too-large') return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
  if (r.reason === 'path-escape-refused') return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes repository root' };
  return { ok: false, code: r.code || 'READ_ERROR', reason: r.reason || 'Unreadable file' };
}

function scanUnquoted(text, pred) {
  for (let i = 0, q = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (q === 1) { if (ch === "'") q = 0; continue; }
    if (q === 2) { if (ch === '\\') { i += 1; continue; } if (ch === '"') q = 0; continue; }
    if (ch === "'" || ch === '"') { q = ch === "'" ? 1 : 2; continue; }
    if (pred(ch, i)) return i;
  }
  return -1;
}

const stripYamlComment = (raw) => { const c = scanUnquoted(raw, (ch, i) => ch === '#' && (i === 0 || /\s/.test(raw[i - 1]))); return (c >= 0 ? raw.slice(0, c) : raw).trimEnd(); };
const unquote = (val) => { const s = String(val || '').trim(); return s.length >= 2 && ((s[0] === "'" && s[s.length - 1] === "'") || (s[0] === '"' && s[s.length - 1] === '"')) ? s.slice(1, -1) : s; };
const indentOf = (raw) => { let n = 0; for (let i = 0; i < raw.length && (raw[i] === ' ' || raw[i] === '\t'); i += 1) n += raw[i] === '\t' ? 2 : 1; return n; };
const splitKeyVal = (text) => { const idx = scanUnquoted(text, (ch, i) => ch === ':' && (i + 1 === text.length || /\s/.test(text[i + 1]))); const key = idx > 0 ? unquote(text.slice(0, idx)) : ''; return key ? { key, val: text.slice(idx + 1).trim() } : null; };

const detectPlatform = (relPath, hasActionsKeys) => {
  const norm = String(relPath || '').replace(/\\/g, '/');
  for (const [prefix, platform] of WORKFLOW_DIRS) if (norm.startsWith(`${prefix}/`) || norm.includes(`/${prefix}/`)) return platform;
  return (norm === '.gitlab-ci.yml' || norm.endsWith('/.gitlab-ci.yml')) ? 'gitlab' : (hasActionsKeys ? 'actions' : 'gitlab');
};
const isPinnedUsesRef = (rawVal) => {
  const val = unquote(rawVal).trim();
  if (!val || val.startsWith('./') || val.startsWith('../')) return true;
  if (val.startsWith('docker://')) return DOCKER_PIN_RE.test(val);
  const at = val.lastIndexOf('@');
  return at > 0 && SHA40_RE.test(val.slice(at + 1));
};
function checkRunLine(text, line, file, isActionsRun, findings) {
  if (isActionsRun) for (const m of text.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) if (UNTRUSTED_EXPR_RE.test(m[1])) findings.push(makeFinding('ci:workflow-script-injection', file, line, `Untrusted expression "${m[1].trim()}" interpolated inside run:`));
  const trimmed = text.trim();
  if (!trimmed.startsWith('#') && (CURL_PIPE_SH_RE.test(trimmed) || WGET_PIPE_SH_RE.test(trimmed))) findings.push(makeFinding('ci:unverified-curl-pipe-shell', file, line, 'Unverified remote script piped directly into shell interpreter'));
}

function auditWorkflowContent(content, relPath, explicitPlatform) {
  const lines = String(content || '').split(/\r?\n/), findings = [], stack = [], steps = [];
  let hasPrTarget = false, hasTopPerms = false, hasActionsKeys = false, block = null, curStep = null;
  const flushStep = () => { if (curStep) { steps.push(curStep); curStep = null; } };
  const popTo = (col) => { while (stack.length > 0 && stack[stack.length - 1].indent >= col) stack.pop(); };

  function handleKeyVal(key, val, keyCol, lineNo) {
    const pKey = stack.length > 1 ? stack[stack.length - 2].key : '', gpKey = stack.length > 2 ? stack[stack.length - 3].key : '', isTop = stack.length === 1;
    if (isTop && key === 'on') { hasActionsKeys = true; if (/\bpull_request_target\b/.test(val)) hasPrTarget = true; }
    else if (stack.length === 2 && pKey === 'on' && key === 'pull_request_target') hasPrTarget = true;
    if (isTop && key === 'jobs') hasActionsKeys = true;
    if (isTop && key === 'permissions') hasTopPerms = true;
    if (key === 'permissions' && (isTop || gpKey === 'jobs') && unquote(val).toLowerCase() === 'write-all') {
      findings.push(makeFinding('ci:write-all-permissions', relPath, lineNo, `${isTop ? 'Workflow' : `Job "${pKey}"`} sets permissions: write-all`));
    }
    if (key === 'uses' && val) {
      if (curStep) curStep.uses = unquote(val);
      if (!isPinnedUsesRef(val)) findings.push(makeFinding('ci:unpinned-action-ref', relPath, lineNo, `Ref "${unquote(val)}" is not pinned to an immutable digest`));
    }
    if (curStep && pKey === 'with' && key === 'ref' && val) { curStep.withRef = unquote(val); curStep.withRefLine = lineNo; }
    if (key === 'run') {
      if (/^[|>][+-]?\d*$/.test(val)) block = { kind: 'run', minIndent: keyCol };
      else if (val) checkRunLine(unquote(val), lineNo, relPath, true, findings);
    } else if (key === 'script' || key === 'before_script' || key === 'after_script') {
      if (/^[|>][+-]?\d*$/.test(val)) block = { kind: 'script', minIndent: keyCol };
      else if (val && !val.startsWith('[')) checkRunLine(unquote(val), lineNo, relPath, false, findings);
    }
  }

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i], lineNo = i + 1, ind = indentOf(raw);
    if (block) {
      if (raw.trim() === '' || ind > block.minIndent) { if (raw.trim() !== '') checkRunLine(raw, lineNo, relPath, block.kind === 'run', findings); continue; }
      block = null;
    }
    const trimmed = stripYamlComment(raw).trim();
    if (!trimmed || trimmed === '---' || trimmed === '...') continue;
    if (curStep && ind <= curStep.dashIndent) flushStep();
    if (trimmed === '-' || trimmed.startsWith('- ')) {
      popTo(ind + 1);
      const parent = stack.length > 0 ? stack[stack.length - 1].key : '';
      const rest = trimmed.length === 1 ? '' : trimmed.slice(1).trimStart(), keyCol = ind + (trimmed.length - rest.length);
      if (parent === 'on' && /\bpull_request_target\b/.test(unquote(rest))) hasPrTarget = true;
      if (parent === 'script' || parent === 'before_script' || parent === 'after_script') {
        if (/^[|>][+-]?\d*$/.test(rest)) block = { kind: 'script', minIndent: ind };
        else if (rest) checkRunLine(unquote(rest), lineNo, relPath, false, findings);
        continue;
      }
      if (parent === 'steps') curStep = { dashIndent: ind, uses: null, withRef: null, withRefLine: lineNo };
      const kv = splitKeyVal(rest);
      if (kv) { popTo(keyCol); stack.push({ indent: keyCol, key: kv.key }); handleKeyVal(kv.key, kv.val, keyCol, lineNo); }
      continue;
    }
    const kv = splitKeyVal(trimmed);
    if (kv) { popTo(ind); stack.push({ indent: ind, key: kv.key }); handleKeyVal(kv.key, kv.val, ind, lineNo); }
  }
  flushStep();

  if (hasPrTarget) {
    for (const s of steps) if (s.uses && CHECKOUT_RE.test(s.uses) && s.withRef && UNTRUSTED_HEAD_REF_RE.test(s.withRef)) {
      findings.push(makeFinding('ci:pull-request-target-head-checkout', relPath, s.withRefLine, `pull_request_target checks out untrusted PR head ref (${s.withRef})`));
    }
  }
  const platform = explicitPlatform || detectPlatform(relPath, hasActionsKeys);
  if (platform !== 'gitlab' && !hasTopPerms) findings.push(makeFinding('ci:missing-explicit-permissions', relPath, 1, 'Workflow lacks a top-level permissions declaration'));
  return { platform, findings };
}

function discoverWorkflowFiles(rootDir) {
  let rootReal;
  try { rootReal = fs.realpathSync(rootDir); } catch (err) {
    return { ok: false, rootReal: null, entries: [], notChecked: [{ path: rootDir, code: (err && err.code) || 'MISSING_ROOT', reason: 'Target directory is missing or unreadable' }] };
  }
  const entries = [], notChecked = [];
  for (const [relDir, platform] of WORKFLOW_DIRS) {
    const absDir = path.join(rootReal, relDir);
    let names, dirReal;
    try { names = fs.readdirSync(absDir).sort(); dirReal = fs.realpathSync(absDir); } catch { continue; /* error-ok: workflow dir absent */ }
    if (dirReal !== rootReal && !dirReal.startsWith(`${rootReal}${path.sep}`)) { notChecked.push({ path: relDir, code: 'PATH_ESCAPE', reason: 'Workflow directory escapes repository root' }); continue; }
    for (const name of names) if (/\.ya?ml$/i.test(name)) entries.push({ absPath: path.join(absDir, name), relPath: `${relDir}/${name}`, platform });
  }
  try { if (fs.readdirSync(rootReal).includes('.gitlab-ci.yml')) entries.push({ absPath: path.join(rootReal, '.gitlab-ci.yml'), relPath: '.gitlab-ci.yml', platform: 'gitlab' }); } catch { /* error-ok: root already resolved */ }
  entries.sort((a, b) => a.relPath.localeCompare(b.relPath));
  return { ok: true, rootReal, entries, notChecked };
}

function auditCiWorkflows(opts = {}) {
  const workflows = [], findings = [], notChecked = [], targets = [];
  let rootReal = null;
  if (opts.dir) {
    const disc = discoverWorkflowFiles(opts.dir);
    notChecked.push(...disc.notChecked);
    if (disc.ok) { rootReal = disc.rootReal; targets.push(...disc.entries); }
  }
  for (const f of Array.isArray(opts.files) ? opts.files : []) {
    const absPath = path.resolve(f);
    targets.push({ absPath, relPath: rootReal ? path.relative(rootReal, absPath).replace(/\\/g, '/') : path.basename(absPath), platform: null });
  }
  for (const item of targets) {
    const read = readTextSafe(item.absPath, rootReal ? { rootReal } : undefined);
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const res = auditWorkflowContent(read.content, item.relPath, item.platform);
    workflows.push({ path: item.relPath, platform: res.platform, sha256: read.sha256, bytes: read.bytes });
    findings.push(...res.findings);
  }
  workflows.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));

  const blockingCount = findings.filter((f) => f.severity === 'BLOCKED').length;
  const advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  let verdict = 'PASSED', reason = `Audited ${workflows.length} workflow(s) with 0 blocking and 0 advisory findings`;
  if (workflows.length === 0 || (notChecked.length > 0 && blockingCount === 0)) {
    verdict = 'NOT CHECKED';
    reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or symlink-rejected` : 'No CI workflow files discovered';
  } else if (blockingCount > 0) { verdict = 'BLOCKED'; reason = `Detected ${blockingCount} blocking CI supply-chain finding(s)`; }
  else if (advisoryCount > 0) { verdict = 'ADVISORY'; reason = `Detected ${advisoryCount} advisory least-privilege finding(s)`; }

  return {
    schemaVersion: '1.0.0', predicateType: CI_POSTURE_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: opts.dir ? path.basename(path.resolve(opts.dir)) : (targets[0] ? targets[0].relPath : 'ci-workflows'),
    verdict, reason, workflows, findings, notChecked,
    summary: { workflowsAudited: workflows.length, workflowsSkipped: notChecked.length, blockingCount, advisoryCount, findingCount: findings.length },
  };
}

const toSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest CI Workflow Posture Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function renderMarkdown(report) {
  const lines = ['# GateTest CI Workflow Posture Report', '', `- **Verdict:** \`${report.verdict}\``, `- **Reason:** ${report.reason}`, `- **Workflows Audited:** ${report.summary.workflowsAudited} (Skipped: ${report.summary.workflowsSkipped})`, `- **Findings:** ${report.summary.blockingCount} blocking, ${report.summary.advisoryCount} advisory`, ''];
  if ((report.workflows || []).length) lines.push('## Workflows', '', '| File | Platform | SHA-256 |', '| --- | --- | --- |', ...report.workflows.map((w) => `| \`${w.path}\` | ${w.platform} | \`${w.sha256.slice(0, 16)}\` |`), '');
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

function signCiPostureReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object') throw new TypeError('report must be an object');
  if (!privateKeyPem) throw new TypeError('Ed25519 private key PEM is required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.workflows || []).length ? report.workflows.map((w) => ({ name: w.path, digest: { sha256: w.sha256 } })) : [{ name: report.target || 'ci-workflows', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: CI_POSTURE_PREDICATE_TYPE, predicate: report };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyCiPostureEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf) return fail('Malformed base64 DSSE payload');
  if (!Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Missing DSSE signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => {
    const sigBuf = e && decodeStrictBase64(e.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: signature rejected */ }
  });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== CI_POSTURE_PREDICATE_TYPE) return fail('Statement type or predicateType mismatch');
  const report = statement.predicate;
  if (!report || typeof report.verdict !== 'string') return fail('Statement missing posture verdict');
  return { ok: true, status: 'verified', verdict: report.verdict, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report };
}

module.exports = { CI_POSTURE_PREDICATE_TYPE, RULES, readTextSafe, discoverWorkflowFiles, auditWorkflowContent, auditCiWorkflows, toSarif, renderMarkdown, signCiPostureReport, verifyCiPostureEnvelope };
