'use strict';

/**
 * Offline Zero-Trust Service Mesh (Istio / Gateway API) mTLS, Authorization & Egress Policy Auditor.
 * Deterministic AST audit over YAML via k8s-yaml-parse, four-state honesty, Markdown/SARIF 2.1.0, Ed25519 DSSE v1.
 */

const fs = require('node:fs'), path = require('node:path');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isExcludedDirAt } = require('./walk-excludes');
const { canonicalJson, sha256Hex, signDsseStatement, verifyDsseStatement } = require('./dsse-envelope');
const { readRegularFileNoFollow } = require('./safe-fs');

const MESH_AUDIT_PREDICATE_TYPE = 'https://gatetest.io/schemas/service-mesh-mtls-audit/v1';
const MAX_MANIFEST_BYTES = 1024 * 1024;
const WEAK_TLS = new Set(['TLS_AUTO', 'TLSV1_0', 'TLSV1_1']);
const DOWNGRADED_MTLS = new Set(['PERMISSIVE', 'DISABLE']);
const WILDCARD_EGRESS_RE = /^(?:\*|\*\.[a-z0-9-]+)$/i;
const ANY_CIDR_RE = /^(?:0\.0\.0\.0\/0|::\/0|\*)$/;

const defRule = (severity, title, remediation) => Object.freeze({ severity, title, remediation });
const RULE_META = Object.freeze({
  'tls-security:mesh-mtls-not-strict': defRule('BLOCKING', 'Service mesh mTLS mode is downgraded or disabled', 'Set PeerAuthentication spec.mtls.mode (and portLevelMtls) to STRICT and avoid DestinationRule tls.mode: DISABLE.'),
  'auth-bypass:mesh-authz-allow-all': defRule('BLOCKING', 'AuthorizationPolicy ALLOW rule permits unrestricted access', 'Remove empty ALLOW rules and replace wildcard principals/namespaces with explicit service-account identities.'),
  'tls-security:mesh-gateway-cleartext-or-weak-tls': defRule('BLOCKING', 'Mesh Gateway serves cleartext HTTP without redirect or weak TLS protocol', 'Enable tls.httpsRedirect: true on HTTP ports and enforce minProtocolVersion: TLSV1_2 or TLSV1_3.'),
  'security:mesh-unrestricted-egress': defRule('ADVISORY', 'ServiceEntry permits external mesh egress', 'Eliminate wildcard MESH_EXTERNAL hosts and restrict egress to approved internal or explicit endpoints.'),
});

const normDarwin = (p) => (typeof p === 'string' && p.trim() && !p.includes('\0') ? ((r) => (process.platform === 'darwin' && /^\/(?:tmp|var|etc)(?:\/|$)/.test(r) ? `/private${r}` : r))(path.resolve(p.trim())) : p);

function readTextSafe(filePath, rootOrOpts) {
  const isObj = Boolean(rootOrOpts) && typeof rootOrOpts === 'object' && !Array.isArray(rootOrOpts);
  let root;
  if (isObj) { for (const k of ['rootReal', 'realRoot', 'rootDir']) if (Object.prototype.hasOwnProperty.call(rootOrOpts, k) && rootOrOpts[k] !== undefined) { root = rootOrOpts[k]; break; } }
  else if (arguments.length >= 2 && rootOrOpts !== undefined) root = rootOrOpts;
  const maxBytes = isObj && rootOrOpts.maxBytes !== undefined ? rootOrOpts.maxBytes : MAX_MANIFEST_BYTES;
  const r = readRegularFileNoFollow(normDarwin(filePath), maxBytes, root === undefined ? null : (root === null ? '' : normDarwin(root)));
  if (r.ok) return { ok: true, content: r.content, bytes: r.bytes, sha256: sha256Hex(r.buffer) };
  if (r.reason === 'symlink-refused') return { ok: false, code: 'SYMLINK_REJECTED', reason: 'Symlink rejected (O_NOFOLLOW)' };
  if (r.reason === 'not-regular-file') return { ok: false, code: 'NOT_A_FILE', reason: 'Target is not a regular file' };
  if (r.reason === 'file-too-large') return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
  if (r.reason === 'path-escape-refused') return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
  return { ok: false, code: r.code || 'READ_ERROR', reason: r.reason || 'Unreadable file' };
}

const mGet = (node, ...keys) => {
  let cur = node;
  for (const k of keys) {
    if (!cur || cur.type !== 'map' || !Object.prototype.hasOwnProperty.call(cur.map, k)) return null;
    cur = cur.map[k];
  }
  return cur;
};
const sVal = (node) => (node && node.type === 'scalar' ? node.value : undefined);
const strVal = (node) => { const v = sVal(node); return v === null || v === undefined ? '' : String(v).trim(); };
const seqItems = (node) => (node && node.type === 'seq' ? node.items : []);
const nodeLine = (node, fallback = 1) => (node && (node.keyLine || node.line)) || fallback;
const strList = (node) => seqItems(node).map((it) => strVal(it)).filter(Boolean);
const pushFinding = (findings, rule, severity, file, line, kind, resource, message) => {
  findings.push({ rule, severity, file, line: Math.max(1, line || 1), kind, resource, message, remediation: RULE_META[rule].remediation });
};

function hasRestrictiveSource(src) {
  const nonWild = (k) => strList(mGet(src, k)).some((v) => v !== '*');
  if (nonWild('principals') || nonWild('namespaces') || nonWild('requestPrincipals')) return true;
  if (strList(mGet(src, 'ipBlocks')).some((v) => !ANY_CIDR_RE.test(v)) || strList(mGet(src, 'remoteIpBlocks')).some((v) => !ANY_CIDR_RE.test(v))) return true;
  return ['notPrincipals', 'notNamespaces', 'notIpBlocks', 'notRemoteIpBlocks', 'notRequestPrincipals'].some((k) => strList(mGet(src, k)).length > 0);
}

function auditPeerAuth(doc, spec, file, resource, findings) {
  const modeNode = mGet(spec, 'mtls', 'mode'), mode = strVal(modeNode).toUpperCase();
  if (DOWNGRADED_MTLS.has(mode)) pushFinding(findings, 'tls-security:mesh-mtls-not-strict', 'BLOCKING', file, nodeLine(modeNode, doc.line), 'PeerAuthentication', resource, `PeerAuthentication "${resource}" sets spec.mtls.mode to ${mode} instead of STRICT`);
  const portMap = mGet(spec, 'portLevelMtls');
  if (portMap && portMap.type === 'map') {
    for (const [port, cfg] of Object.entries(portMap.map)) {
      const pNode = mGet(cfg, 'mode'), pMode = strVal(pNode).toUpperCase();
      if (DOWNGRADED_MTLS.has(pMode)) pushFinding(findings, 'tls-security:mesh-mtls-not-strict', 'BLOCKING', file, nodeLine(pNode, nodeLine(cfg, doc.line)), 'PeerAuthentication', resource, `PeerAuthentication "${resource}" downgrades portLevelMtls[${port}] to ${pMode}`);
    }
  }
}

function auditDestinationRule(doc, spec, file, resource, findings) {
  const checkTls = (tls, scope) => {
    const modeNode = mGet(tls, 'mode');
    if (strVal(modeNode).toUpperCase() === 'DISABLE') pushFinding(findings, 'tls-security:mesh-mtls-not-strict', 'BLOCKING', file, nodeLine(modeNode, doc.line), 'DestinationRule', resource, `DestinationRule "${resource}" sets ${scope} tls.mode to DISABLE`);
  };
  checkTls(mGet(spec, 'trafficPolicy', 'tls'), 'trafficPolicy');
  for (const pls of seqItems(mGet(spec, 'trafficPolicy', 'portLevelSettings'))) checkTls(mGet(pls, 'tls'), 'portLevelSettings');
  for (const sub of seqItems(mGet(spec, 'subsets'))) checkTls(mGet(sub, 'trafficPolicy', 'tls'), `subset "${strVal(mGet(sub, 'name')) || 'unnamed'}"`);
}

function auditAuthzPolicy(doc, spec, file, resource, findings) {
  if ((strVal(mGet(spec, 'action')) || 'ALLOW').toUpperCase() !== 'ALLOW') return;
  for (const ruleNode of seqItems(mGet(spec, 'rules'))) {
    if (!ruleNode || (ruleNode.type === 'scalar' && !ruleNode.value) || (ruleNode.type === 'map' && !Object.keys(ruleNode.map).length)) {
      pushFinding(findings, 'auth-bypass:mesh-authz-allow-all', 'BLOCKING', file, nodeLine(ruleNode, doc.line), 'AuthorizationPolicy', resource, `AuthorizationPolicy "${resource}" contains an empty ALLOW rule ({}), permitting all traffic`);
      continue;
    }
    const hasWhen = seqItems(mGet(ruleNode, 'when')).length > 0;
    for (const fromEntry of seqItems(mGet(ruleNode, 'from'))) {
      const src = mGet(fromEntry, 'source');
      if (!src || src.type !== 'map') continue;
      if (!Object.keys(src.map).length && !hasWhen) {
        pushFinding(findings, 'auth-bypass:mesh-authz-allow-all', 'BLOCKING', file, nodeLine(src, nodeLine(fromEntry, doc.line)), 'AuthorizationPolicy', resource, `AuthorizationPolicy "${resource}" has an empty from.source block without constraints`);
        continue;
      }
      const wildP = strList(mGet(src, 'principals')).includes('*'), wildNs = strList(mGet(src, 'namespaces')).includes('*');
      if ((wildP || wildNs) && !hasRestrictiveSource(src) && !hasWhen) {
        pushFinding(findings, 'auth-bypass:mesh-authz-allow-all', 'BLOCKING', file, nodeLine(mGet(src, wildP ? 'principals' : 'namespaces'), nodeLine(src, doc.line)), 'AuthorizationPolicy', resource, `AuthorizationPolicy "${resource}" allows ${wildP ? 'principals: ["*"]' : 'namespaces: ["*"]'} without restrictive source constraints`);
      }
    }
  }
}

function auditGateway(doc, spec, file, resource, isGwApi, findings) {
  for (const item of seqItems(mGet(spec, isGwApi ? 'listeners' : 'servers'))) {
    const protoNode = isGwApi ? mGet(item, 'protocol') : mGet(item, 'port', 'protocol'), proto = strVal(protoNode).toUpperCase();
    const tls = mGet(item, 'tls');
    if ((proto === 'HTTP' || proto === 'HTTP2') && sVal(mGet(tls, 'httpsRedirect')) !== true) {
      pushFinding(findings, 'tls-security:mesh-gateway-cleartext-or-weak-tls', 'BLOCKING', file, nodeLine(protoNode, nodeLine(item, doc.line)), 'Gateway', resource, `Gateway "${resource}" exposes cleartext ${proto} without tls.httpsRedirect: true`);
    }
    const minNode = mGet(tls, 'minProtocolVersion') || mGet(tls, 'options', 'minProtocolVersion'), minProto = strVal(minNode).toUpperCase();
    if (WEAK_TLS.has(minProto)) pushFinding(findings, 'tls-security:mesh-gateway-cleartext-or-weak-tls', 'BLOCKING', file, nodeLine(minNode, nodeLine(tls, doc.line)), 'Gateway', resource, `Gateway "${resource}" allows weak TLS minProtocolVersion (${minProto})`);
  }
}

function auditServiceEntry(doc, spec, file, resource, findings) {
  if (strVal(mGet(spec, 'location')).toUpperCase() !== 'MESH_EXTERNAL') return;
  const hostsNode = mGet(spec, 'hosts'), hosts = strList(hostsNode), wildcards = hosts.filter((h) => WILDCARD_EGRESS_RE.test(h));
  if (wildcards.length) pushFinding(findings, 'security:mesh-unrestricted-egress', 'BLOCKING', file, nodeLine(hostsNode, doc.line), 'ServiceEntry', resource, `ServiceEntry "${resource}" exposes wildcard MESH_EXTERNAL egress (${wildcards.join(', ')})`);
  else pushFinding(findings, 'security:mesh-unrestricted-egress', 'ADVISORY', file, nodeLine(hostsNode, doc.line), 'ServiceEntry', resource, `ServiceEntry "${resource}" permits MESH_EXTERNAL egress (${hosts.join(', ') || 'unspecified host'})`);
}

function auditDoc(doc, file, counts, findings) {
  if (!doc || doc.type !== 'map') return;
  const apiVersion = strVal(mGet(doc, 'apiVersion')), kind = strVal(mGet(doc, 'kind'));
  if (kind === 'List') { for (const item of seqItems(mGet(doc, 'items'))) auditDoc(item, file, counts, findings); return; }
  const spec = mGet(doc, 'spec');
  if (!apiVersion || !kind || !spec || spec.type !== 'map') return;
  const name = strVal(mGet(doc, 'metadata', 'name')) || 'unnamed', ns = strVal(mGet(doc, 'metadata', 'namespace'));
  const resource = ns ? `${ns}/${name}` : name;
  if (/^security\.istio\.io\//i.test(apiVersion)) {
    if (kind === 'PeerAuthentication') { counts.manifestsAudited += 1; counts.peerAuths += 1; auditPeerAuth(doc, spec, file, resource, findings); }
    else if (kind === 'AuthorizationPolicy') { counts.manifestsAudited += 1; counts.authzPolicies += 1; auditAuthzPolicy(doc, spec, file, resource, findings); }
  } else if (/^networking\.istio\.io\//i.test(apiVersion)) {
    if (kind === 'DestinationRule') { counts.manifestsAudited += 1; auditDestinationRule(doc, spec, file, resource, findings); }
    else if (kind === 'Gateway') { counts.manifestsAudited += 1; counts.gateways += 1; auditGateway(doc, spec, file, resource, false, findings); }
    else if (kind === 'ServiceEntry') { counts.manifestsAudited += 1; counts.serviceEntries += 1; auditServiceEntry(doc, spec, file, resource, findings); }
  } else if (/^gateway\.networking\.k8s\.io\//i.test(apiVersion) && kind === 'Gateway') {
    counts.manifestsAudited += 1; counts.gateways += 1; auditGateway(doc, spec, file, resource, true, findings);
  }
}

function collectYamlTargets(targetPath) {
  const abs = path.resolve(targetPath || '.');
  let lst;
  try { lst = fs.lstatSync(abs); } catch (err) {
    return { rootReal: null, files: [], notChecked: [{ path: targetPath, code: (err && err.code) || 'MISSING', reason: 'Target path is missing or unreadable' }] };
  }
  if (lst.isSymbolicLink()) return { rootReal: null, files: [], notChecked: [{ path: targetPath, code: 'SYMLINK_REJECTED', reason: 'Target symlink rejected (O_NOFOLLOW)' }] };
  if (lst.isFile()) return { rootReal: null, files: [{ absPath: abs, relPath: path.basename(abs) }], notChecked: [] };
  if (!lst.isDirectory()) return { rootReal: null, files: [], notChecked: [{ path: targetPath, code: 'UNSUPPORTED_TARGET', reason: 'Target is neither a regular file nor a directory' }] };
  const rootReal = fs.realpathSync(abs), files = [], notChecked = [];
  const walk = (dir, ancestors) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); } catch (err) {
      notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: 'Directory unreadable' }); return;
    }
    for (const entry of entries) {
      if (entry.isSymbolicLink()) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); }
      else if (entry.isFile() && /\.ya?ml$/i.test(entry.name)) files.push({ absPath: full, relPath: [...ancestors, entry.name].join('/') });
    }
  };
  walk(rootReal, []);
  return { rootReal, files, notChecked };
}

function auditServiceMesh(targetPath, opts = {}) {
  const collected = collectYamlTargets(targetPath);
  const counts = { filesAudited: 0, manifestsAudited: 0, peerAuths: 0, authzPolicies: 0, gateways: 0, serviceEntries: 0 };
  const findings = [], notChecked = [...collected.notChecked], fileDigests = [];
  for (const item of collected.files) {
    const read = collected.rootReal !== null ? readTextSafe(item.absPath, collected.rootReal) : readTextSafe(item.absPath);
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    counts.filesAudited += 1;
    fileDigests.push({ path: item.relPath, sha256: read.sha256 });
    for (const doc of parseYamlDocuments(read.content)) auditDoc(doc, item.relPath, counts, findings);
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.severity === 'BLOCKING').length;
  const advisory = findings.filter((f) => f.severity === 'ADVISORY').length;
  let status = 'PASSED', reason = `Audited ${counts.manifestsAudited} service-mesh manifest(s) across ${counts.filesAudited} file(s) with 0 findings`;
  if (counts.manifestsAudited === 0) {
    status = 'NOT CHECKED'; reason = notChecked.length ? `No service-mesh manifests audited (${notChecked.length} unreadable path(s))` : 'No Istio or Gateway API service-mesh manifests found';
  } else if (blocking > 0) { status = 'BLOCKED'; reason = `Detected ${blocking} blocking service-mesh security finding(s)`; }
  else if (advisory > 0) { status = 'ADVISORY'; reason = `Detected ${advisory} advisory service-mesh egress finding(s)`; }
  else if (notChecked.length > 0) { status = 'NOT CHECKED'; reason = `Incomplete audit: ${notChecked.length} path(s) could not be read`; }
  return {
    schemaVersion: '1.0.0', predicateType: MESH_AUDIT_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: path.basename(path.resolve(targetPath || '.')), status, reason,
    summary: { ...counts, blocking, advisory }, findings, notChecked, fileDigests,
  };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    '# GateTest Service Mesh mTLS & Policy Audit', '',
    `- **Status:** \`${report.status}\``, `- **Reason:** ${report.reason}`,
    `- **Coverage:** ${s.filesAudited} file(s), ${s.manifestsAudited} mesh manifest(s) (PeerAuth: ${s.peerAuths}, Authz: ${s.authzPolicies}, Gateways: ${s.gateways}, ServiceEntries: ${s.serviceEntries})`,
    `- **Findings:** ${s.blocking} blocking, ${s.advisory} advisory`, '',
  ];
  if (report.findings.length) {
    lines.push('## Findings', '', '| Severity | Rule | Location | Resource | Message |', '| --- | --- | --- | --- | --- |',
      ...report.findings.map((f) => `| ${f.severity} | \`${f.rule}\` | \`${f.file}:${f.line}\` | \`${f.kind}/${f.resource}\` | ${f.message} |`), '');
  }
  return lines.join('\n');
}

const formatSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Service Mesh mTLS Auditor', informationUri: 'https://gatetest.io', rules: Object.entries(RULE_META).map(([ruleId, meta]) => ({ id: ruleId, shortDescription: { text: meta.title }, help: { text: meta.remediation }, defaultConfiguration: { level: meta.severity === 'BLOCKING' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.rule, level: f.severity === 'BLOCKING' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

const signDsse = (report, privateKeyPem, keyId) => signDsseStatement(report, privateKeyPem, {
  predicateType: MESH_AUDIT_PREDICATE_TYPE,
  keyId,
  buildSubjects: (r) => ((r.fileDigests || []).length
    ? r.fileDigests.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } }))
    : [{ name: r.target || 'service-mesh', digest: { sha256: sha256Hex(canonicalJson(r)) } }]),
});
const verifyDsse = (envelope, publicKeyPem) => {
  const res = verifyDsseStatement(envelope, publicKeyPem, { predicateType: MESH_AUDIT_PREDICATE_TYPE, requireKeyIdMatch: false, requireStatus: true });
  return res.ok ? { ...res, reportStatus: res.report.status } : res;
};

module.exports = { MESH_AUDIT_PREDICATE_TYPE, RULE_META, readTextSafe, auditServiceMesh, formatMarkdown, formatSarif, signDsse, verifyDsse };
