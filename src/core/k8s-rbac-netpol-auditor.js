'use strict';

/**
 * Offline Kubernetes RBAC, NetworkPolicy & Pod-Security-Admission Zero-Trust Graph Auditor.
 * Zero external deps, zero egress, YAML AST via `k8s-yaml-parse.js`, canonical exclusions
 * via `walk-excludes.js`, four-state verdicts, SARIF 2.1.0, and Ed25519 DSSE v1 signing.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDirAt } = require('./walk-excludes');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');

const PREDICATE_TYPE = 'https://gatetest.io/attestations/k8s-rbac-netpol/v1';
const VALID_STATUSES = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const ESCALATION_VERBS = new Set(['escalate', 'bind', 'impersonate']);
const SECRET_READ_VERBS = new Set(['get', 'list', 'watch', '*']);
const POD_EXEC_RESOURCES = new Set(['pods/exec', 'pods/attach']);
const BROAD_SUBJECTS = new Set(['system:authenticated', 'system:unauthenticated', 'system:serviceaccounts']);
const POD_TEMPLATE_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'Job']);
const RELEVANT_KINDS = new Set([
  'Role', 'ClusterRole', 'RoleBinding', 'ClusterRoleBinding',
  'Namespace', 'NetworkPolicy', 'ServiceAccount', 'Pod', 'CronJob', ...POD_TEMPLATE_KINDS,
]);

const ruleDef = (rule, standing, severity, cwe, cis, title) => Object.freeze({ rule, standing, severity, cwe, cis, title });
const RULES = Object.freeze({
  'kubernetes:rbac-wildcard-privilege': ruleDef('kubernetes:rbac-wildcard-privilege', 'BLOCKED', 'error', 'CWE-269', 'CIS-K8S-5.1.3', 'RBAC rule grants wildcard verbs, resources, or apiGroups'),
  'kubernetes:rbac-escalation-verbs': ruleDef('kubernetes:rbac-escalation-verbs', 'BLOCKED', 'error', 'CWE-269', 'CIS-K8S-5.1.8', 'RBAC rule grants privilege-escalation verb (escalate/bind/impersonate)'),
  'kubernetes:rbac-secrets-read': ruleDef('kubernetes:rbac-secrets-read', 'BLOCKED', 'error', 'CWE-522', 'CIS-K8S-5.1.2', 'RBAC rule grants read access to Kubernetes Secrets'),
  'kubernetes:rbac-pods-exec': ruleDef('kubernetes:rbac-pods-exec', 'BLOCKED', 'error', 'CWE-250', 'CIS-K8S-5.1.3', 'RBAC rule grants pods/exec or pods/attach access'),
  'kubernetes:rbac-cluster-admin-binding': ruleDef('kubernetes:rbac-cluster-admin-binding', 'BLOCKED', 'error', 'CWE-269', 'CIS-K8S-5.1.1', 'High-privilege ClusterRole or wildcard role bound to broad/default subject'),
  'kubernetes:netpol-missing-default-deny': ruleDef('kubernetes:netpol-missing-default-deny', 'ADVISORY', 'warning', 'CWE-284', 'CIS-K8S-5.3.2', 'Namespace lacks default-deny Ingress and Egress NetworkPolicy'),
  'kubernetes:psa-namespace-unrestricted': ruleDef('kubernetes:psa-namespace-unrestricted', 'ADVISORY', 'warning', 'CWE-250', 'CIS-K8S-5.2.1', 'Namespace lacks Pod Security Admission restricted enforcement'),
  'kubernetes:sa-automount-token': ruleDef('kubernetes:sa-automount-token', 'ADVISORY', 'warning', 'CWE-522', 'CIS-K8S-5.1.6', 'Workload or default ServiceAccount does not disable automountServiceAccountToken'),
});

const getProp = (n, k) => (n && n.type === 'map' && Object.prototype.hasOwnProperty.call(n.map, k) ? n.map[k] : null);
const getPath = (n, ...ks) => ks.reduce((a, k) => getProp(a, k), n);
const asBool = (n) => (n && n.type === 'scalar' && typeof n.value === 'boolean' ? n.value : null);
const asStr = (n) => (n && n.type === 'scalar' && n.value !== null ? String(n.value) : null);
const asList = (n) => (n && n.type === 'seq' ? n.items : []);
const asStrList = (n) => asList(n).map(asStr).filter((v) => v !== null);
const cmpAsc = (a, b) => (a < b ? -1 : a > b ? 1 : 0);

const makeFinding = (k, file, line, message, remediation) => {
  const m = RULES[k];
  return { rule: m.rule, standing: m.standing, severity: m.severity, cwe: m.cwe, cis: m.cis, file, line: Number.isInteger(line) ? line : 1, message, remediation };
};
const isEmptyMap = (n) => !n || (n.type === 'map' && Object.keys(n.map).length === 0) || (n.type === 'scalar' && (n.value === null || n.value === ''));
const isBroadSubject = (subj) => {
  const kind = asStr(getProp(subj, 'kind')) || '';
  const subjName = asStr(getProp(subj, 'name')) || '';
  return Boolean(subjName && (BROAD_SUBJECTS.has(subjName) || subjName.startsWith('system:serviceaccounts:') || (kind === 'ServiceAccount' && subjName === 'default')));
};

function collectResources(doc, file, state) {
  if (!doc || doc.type !== 'map') return;
  const kind = asStr(getProp(doc, 'kind'));
  const apiVersion = asStr(getProp(doc, 'apiVersion'));
  if (!kind || !apiVersion) return;
  if (kind === 'List' || kind.endsWith('List')) { asList(getProp(doc, 'items')).forEach((i) => collectResources(i, file, state)); return; }
  if (!RELEVANT_KINDS.has(kind)) return;
  state.manifestsAnalyzed += 1;
  const meta = getProp(doc, 'metadata');
  const entry = { kind, resName: asStr(getProp(meta, 'name')) || '<unnamed>', ns: asStr(getProp(meta, 'namespace')) || 'default', doc, file, line: doc.line || 1 };
  if (kind === 'Role' || kind === 'ClusterRole') state.roles.push(entry);
  else if (kind === 'RoleBinding' || kind === 'ClusterRoleBinding') state.bindings.push(entry);
  else if (kind === 'Namespace') state.namespaces.push(entry);
  else if (kind === 'NetworkPolicy') state.networkPolicies.push(entry);
  else if (kind === 'ServiceAccount') state.serviceAccounts.push(entry);
  else state.workloads.push(entry);
}

function analyzeGraph(state) {
  const findings = [];
  const wildcardRoles = new Set();
  const escalationPaths = [];

  for (const r of state.roles) {
    for (const item of asList(getProp(r.doc, 'rules'))) {
      const apiGroups = asStrList(getProp(item, 'apiGroups'));
      const resources = asStrList(getProp(item, 'resources'));
      const verbs = asStrList(getProp(item, 'verbs'));
      const line = item.line || r.line;
      if (apiGroups.includes('*') || resources.includes('*') || verbs.includes('*')) {
        wildcardRoles.add(`${r.kind}/${r.kind === 'ClusterRole' ? '' : `${r.ns}/`}${r.resName}`);
        findings.push(makeFinding('kubernetes:rbac-wildcard-privilege', r.file, line, `${r.kind} "${r.resName}" grants wildcard (*) privilege`, 'Replace "*" wildcards with explicit least-privilege apiGroups, resources, and verbs.'));
      }
      const badVerbs = verbs.filter((v) => ESCALATION_VERBS.has(v));
      if (badVerbs.length) findings.push(makeFinding('kubernetes:rbac-escalation-verbs', r.file, line, `${r.kind} "${r.resName}" grants escalation verb(s): ${badVerbs.join(', ')}`, 'Remove escalate, bind, and impersonate verbs.'));
      if (resources.includes('secrets') && verbs.some((v) => SECRET_READ_VERBS.has(v))) {
        findings.push(makeFinding('kubernetes:rbac-secrets-read', r.file, line, `${r.kind} "${r.resName}" grants read access to Secrets`, 'Scope Secret access to explicit resourceNames or projected tokens.'));
      }
      const execRes = resources.filter((res) => POD_EXEC_RESOURCES.has(res));
      if (execRes.length) findings.push(makeFinding('kubernetes:rbac-pods-exec', r.file, line, `${r.kind} "${r.resName}" grants ${execRes.join(', ')}`, 'Remove pods/exec and pods/attach from application roles.'));
    }
  }

  for (const b of state.bindings) {
    const roleRef = getProp(b.doc, 'roleRef');
    const refKind = asStr(getProp(roleRef, 'kind')) || (b.kind === 'ClusterRoleBinding' ? 'ClusterRole' : 'Role');
    const refName = asStr(getProp(roleRef, 'name')) || '';
    const refKey = `${refKind}/${refKind === 'ClusterRole' ? '' : `${b.ns}/`}${refName}`;
    if (refName !== 'cluster-admin' && !wildcardRoles.has(refKey)) continue;
    for (const subj of asList(getProp(b.doc, 'subjects'))) {
      if (!isBroadSubject(subj)) continue;
      const subjLabel = `${asStr(getProp(subj, 'kind')) || 'Subject'}:${asStr(getProp(subj, 'name'))}`;
      const line = subj.line || b.line;
      escalationPaths.push({ binding: b.resName, role: refName, subject: subjLabel, file: b.file, line });
      findings.push(makeFinding('kubernetes:rbac-cluster-admin-binding', b.file, line, `${b.kind} "${b.resName}" binds "${refName}" to "${subjLabel}"`, 'Bind least-privilege roles to dedicated non-default ServiceAccounts.'));
    }
  }

  const nsDeny = new Map();
  for (const np of state.networkPolicies) {
    const spec = getProp(np.doc, 'spec');
    if (!spec || !isEmptyMap(getProp(spec, 'podSelector'))) continue;
    const types = asStrList(getProp(spec, 'policyTypes'));
    const entry = nsDeny.get(np.ns) || { ingress: false, egress: false };
    if (types.includes('Ingress') && asList(getProp(spec, 'ingress')).length === 0) entry.ingress = true;
    if (types.includes('Egress') && asList(getProp(spec, 'egress')).length === 0) entry.egress = true;
    nsDeny.set(np.ns, entry);
  }
  for (const nsObj of state.namespaces) {
    const deny = nsDeny.get(nsObj.resName);
    if (!deny || !deny.ingress || !deny.egress) {
      findings.push(makeFinding('kubernetes:netpol-missing-default-deny', nsObj.file, nsObj.line, `Namespace "${nsObj.resName}" lacks default-deny Ingress+Egress NetworkPolicy`, 'Add NetworkPolicy with podSelector: {} and policyTypes: [Ingress, Egress].'));
    }
    const enforce = asStr(getPath(nsObj.doc, 'metadata', 'labels', 'pod-security.kubernetes.io/enforce'));
    if (enforce !== 'restricted') {
      findings.push(makeFinding('kubernetes:psa-namespace-unrestricted', nsObj.file, nsObj.line, `Namespace "${nsObj.resName}" PSA enforce is "${enforce || 'unset'}" (expected "restricted")`, 'Set label pod-security.kubernetes.io/enforce: restricted.'));
    }
  }
  for (const sa of state.serviceAccounts) {
    const am = asBool(getProp(sa.doc, 'automountServiceAccountToken'));
    if ((sa.resName === 'default' && am !== false) || am === true) {
      findings.push(makeFinding('kubernetes:sa-automount-token', sa.file, sa.line, `ServiceAccount "${sa.resName}" (${sa.ns}) does not disable automountServiceAccountToken`, 'Set automountServiceAccountToken: false.'));
    }
  }
  for (const w of state.workloads) {
    const podSpec = w.kind === 'Pod' ? getProp(w.doc, 'spec')
      : (w.kind === 'CronJob' ? getPath(w.doc, 'spec', 'jobTemplate', 'spec', 'template', 'spec') : getPath(w.doc, 'spec', 'template', 'spec'));
    if (!podSpec || podSpec.type !== 'map') continue;
    const amNode = getProp(podSpec, 'automountServiceAccountToken');
    if (asBool(amNode) !== false) {
      findings.push(makeFinding('kubernetes:sa-automount-token', w.file, amNode ? amNode.line : podSpec.line || w.line, `${w.kind} "${w.resName}" does not set automountServiceAccountToken: false`, 'Set automountServiceAccountToken: false in pod spec.'));
    }
  }

  const rank = (s) => (s === 'BLOCKED' ? 0 : s === 'ADVISORY' ? 1 : 2);
  findings.sort((a, b) => rank(a.standing) - rank(b.standing) || cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.rule, b.rule));
  escalationPaths.sort((a, b) => cmpAsc(a.file, b.file) || (a.line - b.line) || cmpAsc(a.binding, b.binding));
  const status = state.manifestsAnalyzed === 0 ? 'NOT CHECKED'
    : (findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED' : (findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));
  return {
    status, verdict: status, ok: status === 'PASSED', manifestsAnalyzed: state.manifestsAnalyzed,
    graphSummary: { roles: state.roles.length, bindings: state.bindings.length, namespaces: state.namespaces.length, networkPolicies: state.networkPolicies.length, serviceAccounts: state.serviceAccounts.length, escalationPaths },
    findings,
  };
}

const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p)) : p);
const pickRoot = (a) => (a === null || a === undefined ? null : (typeof a === 'object' && !Array.isArray(a) ? ((k) => (k ? (a[k] === null ? '' : normDarwin(a[k])) : null))(['rootDir', 'rootReal', 'realRoot'].find((k) => Object.prototype.hasOwnProperty.call(a, k) && a[k] !== undefined)) : normDarwin(a)));

function readRegularNoFollow(filePath, maxBytes, rootDir = null) {
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, pickRoot(rootDir));
  if (r.ok) return { ok: true, content: r.content };
  const map = { 'symlink-refused': 'symlink-rejected', 'path-escape-refused': 'outside-root', 'not-regular-file': 'not-regular-file', 'file-too-large': 'file-too-large' };
  return { ok: false, reason: Object.prototype.hasOwnProperty.call(map, r.reason) ? map[r.reason] : (r.code || 'read-error') };
}

function collectYamlFiles(targetPath, opts = {}) {
  const maxBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 2 * 1024 * 1024;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : 5000;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 25;
  const sources = [];
  const notChecked = [];
  const resolved = path.resolve(targetPath);
  const st = fs.lstatSync(resolved);
  if (st.isSymbolicLink()) return { sources, notChecked: [{ file: targetPath, reason: 'symlink-rejected' }] };
  if (st.isFile()) {
    const r = readRegularNoFollow(resolved, maxBytes);
    if (r.ok) sources.push({ file: path.basename(resolved), content: r.content });
    else notChecked.push({ file: path.basename(resolved), reason: r.reason });
    return { sources, notChecked };
  }
  const realRoot = fs.realpathSync(resolved);
  const queue = [{ dir: realRoot, ancestors: [], relPrefix: '', depth: 0 }];
  while (queue.length > 0 && sources.length < maxFiles) {
    const { dir, ancestors, relPrefix, depth } = queue.shift();
    if (depth > maxDepth) { notChecked.push({ file: relPrefix || '.', reason: 'max-depth' }); continue; }
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpAsc(a.name, b.name))) {
      if (sources.length >= maxFiles) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (entry.isSymbolicLink()) { notChecked.push({ file: rel, reason: 'symlink-rejected' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDirAt(ancestors, entry.name)) continue;
        const realSub = fs.realpathSync(full);
        const relCheck = path.relative(realRoot, realSub);
        if (!relCheck || relCheck.startsWith('..') || path.isAbsolute(relCheck)) { notChecked.push({ file: rel, reason: 'outside-root' }); continue; }
        queue.push({ dir: realSub, ancestors: [...ancestors, entry.name], relPrefix: rel, depth: depth + 1 });
      } else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) {
        const r = readRegularNoFollow(full, maxBytes, realRoot);
        if (r.ok) sources.push({ file: rel, content: r.content });
        else notChecked.push({ file: rel, reason: r.reason });
      }
    }
  }
  return { sources, notChecked };
}

function auditK8sRbacNetpol(targetPath, opts = {}) {
  const state = { manifestsAnalyzed: 0, roles: [], bindings: [], namespaces: [], networkPolicies: [], serviceAccounts: [], workloads: [] };
  const { sources, notChecked } = collectYamlFiles(targetPath, opts);
  for (const s of sources) for (const doc of parseYamlDocuments(s.content)) collectResources(doc, s.file, state);
  const res = analyzeGraph(state);
  const auditDigestSha256 = sha256Hex(canonicalJson({ status: res.status, graphSummary: res.graphSummary, findings: res.findings }));
  const report = { target: targetPath, filesScanned: sources.length, notChecked, auditDigestSha256, ...res };
  if (opts.privateKeyPem) report.dsse = signDsse(report, opts.privateKeyPem, opts);
  return report;
}

function formatMarkdown(report) {
  const g = report.graphSummary;
  const lines = [
    '# Kubernetes RBAC, NetworkPolicy & PSA Zero-Trust Audit', '',
    `- **Status:** \`${report.status}\` | **Files:** ${report.filesScanned} | **Manifests:** ${report.manifestsAnalyzed}`,
    `- **Graph:** Roles=${g.roles}, Bindings=${g.bindings}, Namespaces=${g.namespaces}, NetworkPolicies=${g.networkPolicies}, ServiceAccounts=${g.serviceAccounts}, EscalationPaths=${g.escalationPaths.length}`,
    `- **Digest (SHA-256):** \`${report.auditDigestSha256}\``, '',
  ];
  if (report.findings.length === 0) lines.push(report.status === 'NOT CHECKED' ? 'No relevant Kubernetes manifests found.' : 'All inspected manifests passed zero-trust checks.');
  else lines.push('## Findings', '', ...report.findings.map((f) => `- **[${f.standing}]** \`${f.rule}\` (${f.file}:${f.line}) — ${f.message}`));
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  return {
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
    runs: [{
      tool: { driver: { informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.rule, shortDescription: { text: r.title }, properties: { cwe: r.cwe, cis: r.cis, standing: r.standing } })) } },
      results: report.findings.map((f) => ({ ruleId: f.rule, level: f.standing === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }] })),
    }],
  };
}

const signDsse = (report, privateKeyPem, opts = {}) => signDsseStatement(report, privateKeyPem, {
  predicateType: PREDICATE_TYPE,
  buildSubjects: (r) => [{ name: path.basename(String(opts.subjectName || r.target || 'k8s-target')), digest: { sha256: r.auditDigestSha256 } }],
  buildPredicate: (r) => ({ status: r.status, auditDigestSha256: r.auditDigestSha256, graphSummary: r.graphSummary, manifestsAnalyzed: r.manifestsAnalyzed, findings: r.findings }),
});

const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: PREDICATE_TYPE });
  if (!res.ok) return res;
  const pred = res.predicate;
  if (!VALID_STATUSES.has(pred.status)) return { verified: false, ok: false, valid: false, status: 'tampered', reason: 'Invalid in-toto statement' };
  if (pred.status === 'PASSED' && pred.manifestsAnalyzed === 0) return { verified: false, ok: false, valid: false, status: 'tampered', reason: 'Honesty violation: PASSED requires analyzed manifests' };
  return { ...res, status: pred.status };
};

module.exports = { RULES, readRegularNoFollow, auditK8sRbacNetpol, formatMarkdown, formatSarif, signDsse, verifyDsse };
