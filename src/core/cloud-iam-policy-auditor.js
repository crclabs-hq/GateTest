'use strict';
/**
 * Offline Multi-Cloud IAM Policy & Privilege-Escalation Auditor (AWS IAM JSON / GCP IAM / Azure RBAC).
 * Deterministic, zero-egress, four-state honesty (PASSED | BLOCKED | ADVISORY | NOT CHECKED).
 */
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');

const PREDICATE_TYPE = 'https://gatetest.io/attestation/cloud-iam-audit/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_POLICY_BYTES = 1024 * 1024;
const MAX_FILES = 2000;
const IGNORED_JSON = new Set(['package.json', 'package-lock.json', 'tsconfig.json', 'jsconfig.json', 'npm-shrinkwrap.json', 'composer.json', '.eslintrc.json', '.gatetest.json']);
const PASS_ROLE = 'iam:passrole';
const COMPUTE_ESCALATION = new Set(['lambda:createfunction', 'ec2:runinstances', 'glue:createdevendpoint']);
const DIRECT_ESCALATION = new Set(['iam:createpolicyversion', 'iam:attachuserpolicy', 'iam:attachrolepolicy', 'iam:putrolepolicy', 'sts:assumerole']);
const PUBLIC_SCOPE_CONDITIONS = new Set(['aws:sourceaccount', 'aws:principalorgid', 'aws:sourcearn']);
const GCP_PUBLIC = new Set(['allusers', 'allauthenticatedusers']);
const GCP_PRIMITIVE = new Set(['roles/owner', 'roles/editor']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const asArray = (v) => (v === undefined || v === null ? [] : (Array.isArray(v) ? v : [v]));
const asStrings = (v) => asArray(v).filter((x) => typeof x === 'string' && x.trim().length > 0).map((x) => x.trim());
const toPosixRel = (root, abs) => {
  const rel = path.relative(root, abs);
  return (rel && !rel.startsWith('..') ? rel : path.basename(abs)).split(path.sep).join('/');
};

function readRegularFileNoFollow(filePath, maxBytes = MAX_POLICY_BYTES) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: `exceeds-size-limit (${st.size} > ${maxBytes})` };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : (err.message || 'read-error') };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch (err) { void err; } }
  }
}

function collectJsonFiles(targetPath, opts = {}) {
  const absTarget = path.resolve(targetPath);
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : MAX_FILES;
  const st = fs.lstatSync(absTarget);
  if (st.isSymbolicLink()) throw Object.assign(new Error(`Refusing symlink target: ${targetPath}`), { code: 'ELOOP' });
  if (st.isFile()) return { root: path.dirname(absTarget), files: absTarget.toLowerCase().endsWith('.json') ? [absTarget] : [], truncated: false };
  if (!st.isDirectory()) throw new Error(`Target is neither a regular file nor directory: ${targetPath}`);
  const files = [];
  let truncated = false;
  const walk = (dir, ancestors) => {
    if (truncated) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]);
      } else if (entry.isFile()) {
        const lower = entry.name.toLowerCase();
        if (!lower.endsWith('.json') || IGNORED_JSON.has(lower)) continue;
        if (files.length >= maxFiles) { truncated = true; return; }
        files.push(full);
      }
    }
  };
  walk(absTarget, []);
  return { root: absTarget, files, truncated };
}

function collectConditionEntries(condition) {
  const out = [];
  if (!condition || typeof condition !== 'object' || Array.isArray(condition)) return out;
  for (const [op, block] of Object.entries(condition)) {
    if (!block || typeof block !== 'object' || Array.isArray(block)) continue;
    for (const [k, v] of Object.entries(block)) out.push({ op: op.toLowerCase(), key: k.toLowerCase(), values: asArray(v).map((x) => String(x).toLowerCase()) });
  }
  return out;
}

const hasRestrictivePublicCondition = (c) => collectConditionEntries(c).some((e) => PUBLIC_SCOPE_CONDITIONS.has(e.key) && e.values.some((v) => v.length > 0 && v !== '*'));
const hasMfaOrExternalId = (c) => collectConditionEntries(c).some((e) => (
  (e.key === 'aws:multifactorauthpresent' && e.op.includes('bool') && !e.op.includes('ifexists') && e.values.includes('true'))
  || (e.key === 'aws:externalid' && e.values.some((v) => v.length > 0 && v !== '*'))
));

function extractAwsPrincipals(principal) {
  if (typeof principal === 'string') return { wildcard: principal.trim() === '*', aws: principal.trim() === '*' ? ['*'] : [] };
  if (!principal || typeof principal !== 'object' || Array.isArray(principal)) return { wildcard: false, aws: [] };
  const aws = asStrings(principal.AWS);
  return { wildcard: aws.includes('*'), aws };
}

const isAwsRootOrUser = (p) => /^\d{12}$/.test(p) || /^arn:aws(?:-[a-z0-9-]+)?:iam::\d{12}:(?:root|user\/.+)$/i.test(p);

function extractAwsStatements(doc) {
  const raw = doc.Statement || (doc.PolicyDocument && doc.PolicyDocument.Statement) || (doc.AssumeRolePolicyDocument && doc.AssumeRolePolicyDocument.Statement);
  const stmts = asArray(raw).filter((s) => s && typeof s === 'object' && !Array.isArray(s));
  return stmts.length > 0 && stmts.some((s) => typeof s.Effect === 'string' && /^(?:allow|deny)$/i.test(s.Effect)) ? stmts : null;
}

function auditAwsPolicy(doc, relFile, findings) {
  const stmts = extractAwsStatements(doc);
  if (!stmts) return false;
  const allowActions = new Set();
  const add = (rule, severity, statement, message, remediation) => findings.push({ rule, severity, cloud: 'aws', file: relFile, statement, message, remediation });
  let passRoleStmt = null;
  let computeStmt = null;
  let computeAction = null;
  stmts.forEach((stmt, idx) => {
    if (String(stmt.Effect || '').toLowerCase() !== 'allow') return;
    const sid = typeof stmt.Sid === 'string' && stmt.Sid.trim() ? stmt.Sid.trim() : `Statement[${idx}]`;
    const actionsLower = asStrings(stmt.Action).map((a) => a.toLowerCase());
    const hasWildcardRes = asStrings(stmt.Resource).includes('*');
    if (asStrings(stmt.NotAction).length > 0 || asStrings(stmt.NotResource).length > 0) {
      add('security:iam-notaction-allow', 'blocking', sid, 'Allow statement uses NotAction or NotResource exclusion bypass.', 'Replace NotAction/NotResource with an explicit least-privilege Action and Resource allow-list.');
    }
    if (hasWildcardRes && actionsLower.some((a) => a === '*' || a === '*:*' || a === 'iam:*')) {
      add('security:iam-wildcard-admin', 'blocking', sid, 'Allow statement grants wildcard administrative actions on Resource "*".', 'Scope Action to minimal service operations and restrict Resource to specific ARNs.');
    }
    const directHits = actionsLower.filter((a) => DIRECT_ESCALATION.has(a));
    if (hasWildcardRes && directHits.length > 0) {
      add('security:iam-privilege-escalation', 'blocking', sid, `Allow statement grants privilege-escalation action (${directHits.join(', ')}) on Resource "*".`, 'Restrict target ARN to a dedicated role/policy path and enforce a permissions boundary.');
    }
    for (const a of actionsLower) {
      allowActions.add(a);
      if (a === PASS_ROLE && !passRoleStmt) passRoleStmt = sid;
      if (COMPUTE_ESCALATION.has(a) && !computeStmt) { computeStmt = sid; computeAction = a; }
    }
    const principals = extractAwsPrincipals(stmt.Principal);
    if (principals.wildcard && !hasRestrictivePublicCondition(stmt.Condition)) {
      add('security:iam-public-principal', 'blocking', sid, 'Allow statement exposes resource to Principal "*" without SourceAccount/PrincipalOrgID/SourceArn condition.', 'Restrict Principal to specific accounts or add aws:PrincipalOrgID / aws:SourceAccount condition.');
    }
    if (actionsLower.includes('sts:assumerole') && principals.aws.some(isAwsRootOrUser) && !hasMfaOrExternalId(stmt.Condition)) {
      add('security:iam-assume-role-no-mfa', 'advisory', sid, 'Trust policy allows sts:AssumeRole from an AWS root/user principal without MFA or ExternalId.', 'Require Bool aws:MultiFactorAuthPresent=true or StringEquals aws:ExternalId in Condition.');
    }
  });
  if (allowActions.has(PASS_ROLE) && computeAction) {
    add('security:iam-privilege-escalation', 'blocking', passRoleStmt === computeStmt ? passRoleStmt : `${passRoleStmt}+${computeStmt}`, `Policy combines iam:PassRole with ${computeAction}, enabling compute-based privilege escalation.`, 'Separate role-passing from compute launch permissions and constrain iam:PassRole to specific role ARNs.');
  }
  return true;
}

function auditGcpPolicy(doc, relFile, findings) {
  if (!Array.isArray(doc.bindings)) return false;
  const valid = doc.bindings.filter((b) => b && typeof b === 'object' && typeof b.role === 'string' && Array.isArray(b.members));
  if (valid.length === 0) return false;
  valid.forEach((binding, idx) => {
    const pubMembers = asStrings(binding.members).filter((m) => GCP_PUBLIC.has(m.toLowerCase()));
    const isPrimitive = GCP_PRIMITIVE.has(binding.role.trim().toLowerCase());
    if (pubMembers.length > 0 || isPrimitive) {
      const reasons = [...(pubMembers.length ? [`public member (${pubMembers.join(', ')})`] : []), ...(isPrimitive ? [`primitive role (${binding.role})`] : [])];
      findings.push({
        rule: 'security:gcp-iam-public-or-primitive', severity: 'blocking', cloud: 'gcp', file: relFile, statement: `bindings[${idx}]`,
        message: `GCP IAM binding grants ${reasons.join(' and ')}.`,
        remediation: 'Remove allUsers/allAuthenticatedUsers and replace primitive roles with predefined least-privilege roles.',
      });
    }
  });
  return true;
}

function auditAzureRole(doc, relFile, findings) {
  const src = doc.properties && typeof doc.properties === 'object' && !Array.isArray(doc.properties) ? doc.properties : doc;
  const perms = Array.isArray(src.Permissions) ? src.Permissions : (Array.isArray(src.permissions) ? src.permissions : null);
  const scopes = Array.isArray(src.AssignableScopes) ? src.AssignableScopes : (Array.isArray(src.assignableScopes) ? src.assignableScopes : null);
  if (!perms && !scopes) return false;
  if (perms && !scopes && !perms.some((p) => p && typeof p === 'object' && (Array.isArray(p.Actions) || Array.isArray(p.actions)))) return false;
  const wildActions = [];
  for (const p of perms || []) {
    if (!p || typeof p !== 'object') continue;
    for (const a of asStrings(p.Actions || p.actions)) {
      const lower = a.toLowerCase();
      if (lower === '*' || lower === 'microsoft.authorization/*/write' || lower === 'microsoft.authorization/*') wildActions.push(a);
    }
  }
  const hasRootScope = asStrings(scopes || []).includes('/');
  if (wildActions.length > 0 || hasRootScope) {
    const reasons = [...(wildActions.length ? [`wildcard actions (${wildActions.join(', ')})`] : []), ...(hasRootScope ? ['tenant root AssignableScope "/"'] : [])];
    findings.push({
      rule: 'security:azure-rbac-wildcard-scope', severity: 'blocking', cloud: 'azure', file: relFile,
      statement: typeof src.Name === 'string' && src.Name.trim() ? src.Name.trim() : 'CustomRole',
      message: `Azure RBAC custom role defines ${reasons.join(' and ')}.`,
      remediation: 'Replace wildcard Actions with explicit resource operations and scope AssignableScopes to a subscription or resource group.',
    });
  }
  return true;
}

function auditCloudIamPolicies(targetPath, opts = {}) {
  const { root, files, truncated } = collectJsonFiles(targetPath, opts);
  const findings = [];
  const notChecked = truncated ? [{ path: '.', reason: `file-cap-reached (${opts.maxFiles || MAX_FILES})` }] : [];
  let awsPolicies = 0; let gcpPolicies = 0; let azureRoles = 0;
  for (const absFile of files) {
    const relFile = toPosixRel(root, absFile);
    const read = readRegularFileNoFollow(absFile, opts.maxBytes || MAX_POLICY_BYTES);
    if (!read.ok) { notChecked.push({ path: relFile, reason: read.reason }); continue; }
    let doc;
    try { doc = JSON.parse(read.content); } catch (err) { void err; continue; }
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) continue;
    if (auditAwsPolicy(doc, relFile, findings)) awsPolicies += 1;
    if (auditGcpPolicy(doc, relFile, findings)) gcpPolicies += 1;
    if (auditAzureRole(doc, relFile, findings)) azureRoles += 1;
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.rule.localeCompare(b.rule) || a.statement.localeCompare(b.statement));
  const filesAudited = awsPolicies + gcpPolicies + azureRoles;
  const blocking = findings.filter((f) => f.severity === 'blocking').length;
  const advisory = findings.filter((f) => f.severity === 'advisory').length;
  const status = filesAudited === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const report = { status, target: path.resolve(targetPath), summary: { filesAudited, awsPolicies, gcpPolicies, azureRoles, blocking, advisory }, findings, notChecked };
  if (opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem, opts);
  return report;
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# Cloud IAM Policy Audit', '',
    `- **Status:** \`${report.status}\``,
    `- **Policies Audited:** ${s.filesAudited} (AWS: ${s.awsPolicies}, GCP: ${s.gcpPolicies}, Azure: ${s.azureRoles})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`,
  ];
  if (report.findings.length > 0) {
    lines.push('', '| Rule | Severity | Cloud | File | Statement | Message |', '|---|---|---|---|---|---|');
    for (const f of report.findings) lines.push(`| \`${f.rule}\` | ${f.severity} | ${f.cloud} | \`${f.file}\` | \`${f.statement}\` | ${f.message.replace(/\|/g, '\\|')} |`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const rulesMap = new Map();
  const results = report.findings.map((f) => {
    const level = f.severity === 'blocking' ? 'error' : 'warning';
    if (!rulesMap.has(f.rule)) rulesMap.set(f.rule, { id: f.rule, shortDescription: { text: f.message }, defaultConfiguration: { level }, help: { text: f.remediation } });
    return {
      ruleId: f.rule, level, message: { text: `${f.message} (${f.statement})` },
      locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: 1 } } }],
      properties: { cloud: f.cloud, statement: f.statement },
    };
  });
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{ tool: { driver: { name: 'GateTest Cloud IAM Auditor', informationUri: 'https://gatetest.io', rules: [...rulesMap.values()].sort((a, b) => a.id.localeCompare(b.id)) } }, results, properties: { status: report.status, summary: report.summary } }],
  };
}

function signDsse(report, privateKeyPem, opts = {}) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got "${privKey.asymmetricKeyType}"`);
  const core = { status: report.status, summary: report.summary, findings: report.findings, notChecked: report.notChecked || [] };
  const statement = {
    _type: IN_TOTO_STATEMENT_TYPE,
    subject: [{ name: path.basename(report.target || 'iam-audit'), digest: { sha256: sha256(canonicalJson(core)) } }],
    predicateType: PREDICATE_TYPE,
    predicate: { ...core, timestamp: opts.issuedAt || new Date().toISOString() },
  };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyIdForPublicKey(crypto.createPublicKey(privKey)), sig }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, verified: false, reason: 'Invalid DSSE envelope' };
  if (typeof envelope.payload !== 'string' || !STRICT_B64_RE.test(envelope.payload) || !Array.isArray(envelope.signatures) || envelope.signatures.length === 0) return { ok: false, verified: false, reason: 'Malformed DSSE payload or signatures' };
  const pubKey = crypto.createPublicKey(publicKeyPem);
  if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, verified: false, reason: 'Expected ed25519 public key' };
  const expectedKeyId = keyIdForPublicKey(pubKey);
  const payloadBuf = Buffer.from(envelope.payload, 'base64');
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.some((entry) => {
    if (!entry || typeof entry.keyid !== 'string' || typeof entry.sig !== 'string' || !STRICT_B64_RE.test(entry.sig)) return false;
    const a = Buffer.from(entry.keyid, 'utf8');
    const b = Buffer.from(expectedKeyId, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const sigBuf = Buffer.from(entry.sig, 'base64');
    return sigBuf.length === 64 && crypto.verify(null, pae, pubKey, sigBuf);
  });
  if (!matched) return { ok: false, verified: false, reason: 'DSSE Ed25519 signature verification failed' };
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return { ok: false, verified: false, reason: `Invalid statement JSON: ${err.message}` }; }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return { ok: false, verified: false, reason: 'Unexpected in-toto statement type' };
  return { ok: true, verified: true, keyid: expectedKeyId, status: statement.predicate && statement.predicate.status, statement };
}

module.exports = { PREDICATE_TYPE, auditCloudIamPolicies, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow };
