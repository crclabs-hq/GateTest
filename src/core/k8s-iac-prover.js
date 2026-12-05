'use strict';

/**
 * Deterministic Offline Kubernetes, Docker Compose & Dockerfile IaC Security Prover.
 * Zero external dependencies, zero network egress, linear O(N) parsing.
 * Four-state verdicts (`PASSED` | `BLOCKED` | `ADVISORY` | `NOT CHECKED`) with
 * exact 1-based line numbers and CWE/CIS metadata.
 */

const fs = require('node:fs');
const path = require('node:path');
const { isExcludedDir } = require('./walk-excludes');
const { parseDockerfileAst, isRootUser, runCommandText } = require('./ast-dockerfile');
const { parseYamlDocuments } = require('./k8s-yaml-parse');
const { isDockerfileName, nonProductionReason } = require('./oci-image-role');
const { hasBlockingStanding } = require('./rule-standing-gate');

const DEFAULT_MAX_FILE_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_FILES = 5000;
const DEFAULT_MAX_DEPTH = 25;

const ruleMeta = (id, cwe, cis, severity, standing, title) => Object.freeze({ id, cwe, cis, severity, standing, title });

const IAC_PROVER_RULES = Object.freeze({
  'iac-k8s-privileged-container': ruleMeta('iac-k8s-privileged-container', 'CWE-250', 'CIS-K8S-5.2.1', 'error', 'BLOCKED', 'Privileged container execution'),
  'iac-k8s-host-namespace-or-socket': ruleMeta('iac-k8s-host-namespace-or-socket', 'CWE-250', 'CIS-K8S-5.2.2', 'error', 'BLOCKED', 'Host namespace sharing or sensitive host socket/root mount'),
  'iac-k8s-dangerous-capabilities': ruleMeta('iac-k8s-dangerous-capabilities', 'CWE-250', 'CIS-K8S-5.2.8', 'error', 'BLOCKED', 'Dangerous Linux capability granted'),
  'iac-k8s-run-as-root': ruleMeta('iac-k8s-run-as-root', 'CWE-250', 'CIS-K8S-5.2.6', 'error', 'BLOCKED', 'Container configured to run as root or lacking runAsNonRoot'),
  'iac-k8s-plaintext-secret-env': ruleMeta('iac-k8s-plaintext-secret-env', 'CWE-798', 'CIS-K8S-5.4.1', 'error', 'BLOCKED', 'Plaintext secret value in container environment variable'),
  'iac-dockerfile-insecure-supply-chain': ruleMeta('iac-dockerfile-insecure-supply-chain', 'CWE-829', 'CIS-DOCKER-4.1', 'error', 'BLOCKED', 'Insecure Dockerfile base image, curl/wget pipe-to-shell, or root USER'),
});

const POD_TEMPLATE_KINDS = new Set(['Deployment', 'StatefulSet', 'DaemonSet', 'ReplicaSet', 'ReplicationController', 'Job']);
const DANGEROUS_CAPS = new Set(['SYS_ADMIN', 'NET_ADMIN', 'ALL', 'SYS_PTRACE', 'DAC_OVERRIDE']);
const DANGEROUS_HOST_PATHS = new Set(['/', '/var/run/docker.sock', '/run/docker.sock', '/run/containerd/containerd.sock', '/var/run/crio/crio.sock']);
const SECRET_ENV_NAME_RE = /(?:^|_)(?:SECRET|TOKEN|PASSWORD|API_KEY|PRIVATE_KEY)$/i;
const INTERPOLATION_RE = /\$\{[^}]+\}|\$\([^)]+\)/;
const PLACEHOLDER_SECRET_RE = /^(?:changeme|change[_-]?me|replace[_-]?me|your[_-].*|example(?:[_-].*)?|dummy|test|fake|placeholder|redacted|todo|none|null|xxx+|\*+|<[^>]+>)$/i;
const CURL_PIPE_SHELL_RE = /\b(?:curl|wget)\b[^|;\n]*\|\s*(?:sudo\s+)?(?:env\s+)?(?:\/(?:usr\/)?bin\/)?(?:ba|da|a|z)?sh\b/i;

/* ============================ AST Helpers ============================ */

const getProp = (node, key) => (node && node.type === 'map' && Object.prototype.hasOwnProperty.call(node.map, key) ? node.map[key] : null);
const getPath = (node, ...keys) => keys.reduce((acc, k) => getProp(acc, k), node);
const asBool = (node) => (node && node.type === 'scalar' && typeof node.value === 'boolean' ? node.value : null);
const asStr = (node) => (node && node.type === 'scalar' && node.value !== null ? String(node.value) : null);
const asList = (node) => (node && node.type === 'seq' ? node.items : []);
const asInt = (node) => {
  if (!node || node.type !== 'scalar' || node.value === null) return null;
  if (typeof node.value === 'number' && Number.isInteger(node.value)) return node.value;
  return typeof node.value === 'string' && /^\d+$/.test(node.value.trim()) ? Number(node.value.trim()) : null;
};

function isDangerousHostPath(rawPath) {
  const clean = String(rawPath || '').trim().replace(/\/+/g, '/');
  return DANGEROUS_HOST_PATHS.has(clean === '/' ? '/' : clean.replace(/\/+$/, ''));
}

function isIgnoredSecretValue(val) {
  const t = String(val || '').trim();
  return !t || INTERPOLATION_RE.test(t) || PLACEHOLDER_SECRET_RE.test(t);
}

const extractStandingOpts = (opts) => (opts && (opts.ledger || opts.ledgerPath) ? { ledger: opts.ledger, ledgerPath: opts.ledgerPath } : {});

function makeFinding(ruleId, file, line, message, suggestion, overrides = {}, standingOpts = {}) {
  const meta = IAC_PROVER_RULES[ruleId];
  const wantsBlock = overrides.standing !== 'ADVISORY';
  const blocks = wantsBlock && hasBlockingStanding(ruleId, 'k8s-iac-prover', standingOpts);
  const standing = blocks ? 'BLOCKED' : 'ADVISORY';
  return {
    rule: meta.id, ruleId: meta.id, cwe: overrides.cwe || meta.cwe, cis: overrides.cis || meta.cis,
    severity: blocks ? 'error' : 'warning', standing, verdict: standing, advisoryOnly: !wantsBlock,
    file, line, message, suggestion,
  };
}

const computeVerdict = (findings) => (findings.some((f) => f.standing === 'BLOCKED') ? 'BLOCKED'
  : (findings.some((f) => f.standing === 'ADVISORY') ? 'ADVISORY' : 'PASSED'));

/* ============================ K8s & Compose Provers ============================ */

function auditK8sPodSpec(podSpec, filePath, findings, standingOpts) {
  for (const field of ['hostNetwork', 'hostPID', 'hostIPC']) {
    const node = getProp(podSpec, field);
    if (asBool(node) === true) {
      findings.push(makeFinding('iac-k8s-host-namespace-or-socket', filePath, node.line,
        `Pod shares host namespace via ${field}: true`, `Remove ${field}: true or set it to false.`, {}, standingOpts));
    }
  }
  for (const vol of asList(getProp(podSpec, 'volumes'))) {
    const hpNode = getPath(vol, 'hostPath', 'path');
    const hpVal = asStr(hpNode);
    if (hpVal && isDangerousHostPath(hpVal)) {
      findings.push(makeFinding('iac-k8s-host-namespace-or-socket', filePath, hpNode.line,
        `Volume mounts sensitive host path "${hpVal}" via hostPath`,
        'Avoid mounting the host root filesystem or container runtime socket into pods.', {}, standingOpts));
    }
  }

  const podSec = getProp(podSpec, 'securityContext');
  const podRunAsUserNode = getProp(podSec, 'runAsUser');
  const podRunAsUser = asInt(podRunAsUserNode);
  const podRunAsNonRoot = asBool(getProp(podSec, 'runAsNonRoot'));
  if (podRunAsUser === 0) {
    findings.push(makeFinding('iac-k8s-run-as-root', filePath, podRunAsUserNode.line,
      'Pod securityContext explicitly sets runAsUser: 0 (root)',
      'Set runAsNonRoot: true and a non-zero runAsUser (e.g. 10001).', {}, standingOpts));
  }

  const containers = [
    ...asList(getProp(podSpec, 'containers')),
    ...asList(getProp(podSpec, 'initContainers')),
    ...asList(getProp(podSpec, 'ephemeralContainers')),
  ];
  for (const c of containers) {
    const cName = asStr(getProp(c, 'name')) || 'container';
    const cSec = getProp(c, 'securityContext');
    const privNode = getProp(cSec, 'privileged');
    if (asBool(privNode) === true) {
      findings.push(makeFinding('iac-k8s-privileged-container', filePath, privNode.line,
        `Container "${cName}" runs with securityContext.privileged: true`,
        'Set securityContext.privileged: false and grant only minimal capabilities.', {}, standingOpts));
    }
    for (const capNode of asList(getPath(cSec, 'capabilities', 'add'))) {
      const cap = asStr(capNode);
      if (cap && DANGEROUS_CAPS.has(cap.toUpperCase().replace(/^CAP_/, ''))) {
        findings.push(makeFinding('iac-k8s-dangerous-capabilities', filePath, capNode.line,
          `Container "${cName}" adds dangerous Linux capability "${cap}"`,
          'Drop ALL capabilities and avoid SYS_ADMIN, NET_ADMIN, ALL, SYS_PTRACE, or DAC_OVERRIDE.', {}, standingOpts));
      }
    }
    const cRunAsUserNode = getProp(cSec, 'runAsUser');
    const cRunAsNonRootNode = getProp(cSec, 'runAsNonRoot');
    const cRunAsNonRoot = asBool(cRunAsNonRootNode);
    if (asInt(cRunAsUserNode) === 0) {
      findings.push(makeFinding('iac-k8s-run-as-root', filePath, cRunAsUserNode.line,
        `Container "${cName}" explicitly sets runAsUser: 0 (root)`,
        'Set runAsNonRoot: true and a non-zero runAsUser (e.g. 10001).', {}, standingOpts));
    } else if (podRunAsUser !== 0 && (cRunAsNonRoot !== null ? cRunAsNonRoot : podRunAsNonRoot) !== true) {
      const line = cRunAsNonRoot === false ? cRunAsNonRootNode.line : (getProp(c, 'name')?.line || c.line);
      findings.push(makeFinding('iac-k8s-run-as-root', filePath, line,
        `Container "${cName}" does not enforce securityContext.runAsNonRoot: true`,
        'Set securityContext.runAsNonRoot: true at the pod or container level.',
        { severity: 'warning', standing: 'ADVISORY' }, standingOpts));
    }
    for (const envItem of asList(getProp(c, 'env'))) {
      const envName = asStr(getProp(envItem, 'name'));
      if (!envName || !SECRET_ENV_NAME_RE.test(envName) || getProp(envItem, 'valueFrom')) continue;
      const valNode = getProp(envItem, 'value');
      const envVal = asStr(valNode);
      if (envVal !== null && !isIgnoredSecretValue(envVal)) {
        findings.push(makeFinding('iac-k8s-plaintext-secret-env', filePath, valNode.line,
          `Container "${cName}" sets secret env "${envName}" to a plaintext literal`,
          'Reference secrets via valueFrom.secretKeyRef instead of literal values.', {}, standingOpts));
      }
    }
  }
}

function auditComposeDoc(doc, filePath, findings, standingOpts) {
  const services = getProp(doc, 'services');
  if (!services || services.type !== 'map') return false;
  const entries = Object.entries(services.map).filter(([, svc]) => svc && svc.type === 'map');
  if (entries.length === 0) return false;
  for (const [svcName, svc] of entries) {
    const privNode = getProp(svc, 'privileged');
    if (asBool(privNode) === true) {
      findings.push(makeFinding('iac-k8s-privileged-container', filePath, privNode.line,
        `Compose service "${svcName}" runs with privileged: true`,
        'Set privileged: false and drop unnecessary capabilities.', { cis: 'CIS-DOCKER-5.4' }, standingOpts));
    }
    for (const nsKey of ['network_mode', 'pid', 'ipc']) {
      const nsNode = getProp(svc, nsKey);
      const nsVal = asStr(nsNode);
      if (nsVal && nsVal.trim().toLowerCase() === 'host') {
        findings.push(makeFinding('iac-k8s-host-namespace-or-socket', filePath, nsNode.line,
          `Compose service "${svcName}" shares host namespace via ${nsKey}: host`,
          `Avoid ${nsKey}: host and use an isolated internal network.`, { cis: 'CIS-DOCKER-5.9' }, standingOpts));
      }
    }
    for (const vol of asList(getProp(svc, 'volumes'))) {
      const srcNode = vol.type === 'map' ? getProp(vol, 'source') : null;
      const raw = vol.type === 'scalar' ? asStr(vol) : null;
      const hostSrc = srcNode ? asStr(srcNode) : (raw && raw.includes(':') ? raw.split(':')[0].trim() : null);
      if (hostSrc && isDangerousHostPath(hostSrc)) {
        findings.push(makeFinding('iac-k8s-host-namespace-or-socket', filePath, srcNode ? srcNode.line : vol.line,
          `Compose service "${svcName}" mounts sensitive host path "${hostSrc}"`,
          'Never mount the host root filesystem or container runtime socket.', { cis: 'CIS-DOCKER-5.31' }, standingOpts));
      }
    }
    for (const capNode of asList(getProp(svc, 'cap_add'))) {
      const cap = asStr(capNode);
      if (cap && DANGEROUS_CAPS.has(cap.toUpperCase().replace(/^CAP_/, ''))) {
        findings.push(makeFinding('iac-k8s-dangerous-capabilities', filePath, capNode.line,
          `Compose service "${svcName}" grants dangerous capability "${cap}"`,
          'Use cap_drop: [ALL] and avoid SYS_ADMIN, NET_ADMIN, ALL, SYS_PTRACE, or DAC_OVERRIDE.', { cis: 'CIS-DOCKER-5.3' }, standingOpts));
      }
    }
    const userNode = getProp(svc, 'user');
    const userVal = asStr(userNode);
    if (userVal !== null && isRootUser(userVal)) {
      findings.push(makeFinding('iac-k8s-run-as-root', filePath, userNode.line,
        `Compose service "${svcName}" explicitly runs as root user "${userVal}"`,
        'Configure a non-root UID/GID (e.g. user: "10001:10001").', { cis: 'CIS-DOCKER-4.1' }, standingOpts));
    }
    const envNode = getProp(svc, 'environment');
    const envPairs = envNode && envNode.type === 'map'
      ? Object.entries(envNode.map).map(([k, n]) => ({ k, v: asStr(n), line: n.line }))
      : asList(envNode).map((n) => {
        const s = asStr(n); const eq = s ? s.indexOf('=') : -1;
        return eq > 0 ? { k: s.slice(0, eq).trim(), v: s.slice(eq + 1).trim(), line: n.line } : null;
      }).filter(Boolean);
    for (const { k, v, line } of envPairs) {
      if (SECRET_ENV_NAME_RE.test(k) && v !== null && !isIgnoredSecretValue(v)) {
        findings.push(makeFinding('iac-k8s-plaintext-secret-env', filePath, line,
          `Compose service "${svcName}" sets secret env "${k}" to a plaintext literal`,
          'Use Docker secrets (*_FILE) or runtime environment interpolation instead.', {}, standingOpts));
      }
    }
  }
  return true;
}

function auditYamlDocument(doc, filePath, findings, standingOpts) {
  if (!doc || doc.type !== 'map') return false;
  const kind = asStr(getProp(doc, 'kind'));
  const apiVersion = asStr(getProp(doc, 'apiVersion'));
  if (kind && apiVersion) {
    if (kind === 'List' || kind.endsWith('List')) {
      for (const item of asList(getProp(doc, 'items'))) auditYamlDocument(item, filePath, findings, standingOpts);
      return true;
    }
    const podSpec = kind === 'Pod' ? getProp(doc, 'spec')
      : (POD_TEMPLATE_KINDS.has(kind) ? getPath(doc, 'spec', 'template', 'spec')
        : (kind === 'CronJob' ? getPath(doc, 'spec', 'jobTemplate', 'spec', 'template', 'spec') : null));
    if (podSpec && podSpec.type === 'map') auditK8sPodSpec(podSpec, filePath, findings, standingOpts);
    return true;
  }
  return getProp(doc, 'services') ? auditComposeDoc(doc, filePath, findings, standingOpts) : false;
}

function scanK8sManifest(source, filePath = '<memory>.yaml', opts = {}) {
  if (typeof source !== 'string') {
    return { file: filePath, kind: 'yaml', documents: 0, matchedDocuments: 0, isK8sOrCompose: false, findings: [], verdict: 'NOT CHECKED', reason: 'invalid-source' };
  }
  const standingOpts = extractStandingOpts(opts);
  const docs = parseYamlDocuments(source);
  const findings = [];
  let matchedDocuments = 0;
  for (const doc of docs) {
    if (auditYamlDocument(doc, filePath, findings, standingOpts)) matchedDocuments += 1;
  }
  return { file: filePath, kind: 'yaml', documents: docs.length, matchedDocuments, isK8sOrCompose: matchedDocuments > 0, findings, verdict: computeVerdict(findings) };
}

/* ============================ Dockerfile Prover ============================ */

function isUnpinnedBaseImage(image) {
  const img = String(image || '').trim();
  if (!img || img.toLowerCase() === 'scratch' || /@sha256:[0-9a-f]{16,}/i.test(img)) return false;
  const namePart = img.slice(img.lastIndexOf('/') + 1);
  const colonIdx = namePart.indexOf(':');
  if (colonIdx < 0) return 'missing tag or digest';
  const tag = namePart.slice(colonIdx + 1).trim().toLowerCase();
  return !tag || tag === 'latest' ? 'uses mutable :latest tag' : false;
}

function scanDockerfile(source, filePath = 'Dockerfile', opts = {}) {
  if (typeof source !== 'string') {
    return { file: filePath, kind: 'dockerfile', stages: 0, findings: [], verdict: 'NOT CHECKED', reason: 'invalid-source' };
  }
  const standingOpts = extractStandingOpts(opts);
  const ast = parseDockerfileAst(source);
  const findings = [];
  let nonProduction = null;
  for (const stage of ast.stages) {
    for (const inst of stage.instructions) {
      if (inst.type === 'RUN' && CURL_PIPE_SHELL_RE.test(runCommandText(inst))) {
        findings.push(makeFinding('iac-dockerfile-insecure-supply-chain', filePath, inst.startLine,
          'Dockerfile RUN pipes curl/wget output directly into a shell',
          'Download artifacts, verify their SHA-256 digest, and execute locally instead of piping to sh/bash.',
          { cwe: 'CWE-829', cis: 'CIS-DOCKER-4.7' }, standingOpts));
      }
    }
  }
  if (ast.stages.length > 0) {
    const finalStage = ast.stages[ast.stages.length - 1];
    let rootStage = finalStage;
    const seen = new Set();
    while (rootStage.parentStage && !seen.has(rootStage)) { seen.add(rootStage); rootStage = rootStage.parentStage; }
    const unpinned = isUnpinnedBaseImage(rootStage.resolvedImage);
    if (unpinned) {
      findings.push(makeFinding('iac-dockerfile-insecure-supply-chain', filePath, rootStage.fromLine,
        `Final Dockerfile stage base image "${rootStage.resolvedImage}" ${unpinned}`,
        'Pin FROM to a specific version tag and/or immutable @sha256 digest.', { cwe: 'CWE-829', cis: 'CIS-DOCKER-4.1' }, standingOpts));
    }
    // Only the final stage is judged, and only when it ships: a dev/test image is not a runtime image (see oci-image-role.js).
    nonProduction = nonProductionReason(filePath, finalStage.alias, opts.composeTestOnly);
    if (!finalStage.hasNonRootBase && !nonProduction) {
      if (!finalStage.effectiveUser) {
        findings.push(makeFinding('iac-dockerfile-insecure-supply-chain', filePath, finalStage.fromLine,
          'Final Dockerfile stage does not specify a non-root USER instruction',
          'Add a dedicated unprivileged user (e.g. USER 10001:10001 or USER nonroot).', { cwe: 'CWE-250', cis: 'CIS-DOCKER-4.1' }, standingOpts));
      } else if (isRootUser(finalStage.effectiveUser)) {
        const lastRoot = finalStage.explicitRootUsers[finalStage.explicitRootUsers.length - 1];
        findings.push(makeFinding('iac-dockerfile-insecure-supply-chain', filePath, lastRoot ? lastRoot.line : finalStage.fromLine,
          `Final Dockerfile stage runs as root user "${finalStage.effectiveUser}"`,
          'Switch to a non-root user before the end of the final stage (e.g. USER 10001:10001).', { cwe: 'CWE-250', cis: 'CIS-DOCKER-4.1' }, standingOpts));
      }
    }
  }
  return { file: filePath, kind: 'dockerfile', stages: ast.stages.length, findings, nonProduction, verdict: computeVerdict(findings) };
}

/* ============================ Directory Scanner ============================ */

const isContainedInRoot = (realRoot, target) => {
  const rel = path.relative(realRoot, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};

function readRegularFileNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code ? err.code : 'read-error' };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

const classifyIacFile = (name) => (isDockerfileName(name) ? 'dockerfile' : (/\.(?:ya?ml)$/i.test(name) ? 'yaml' : null));

function scanIacDirectory(rootDir, opts = {}) {
  const maxFileBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : DEFAULT_MAX_FILE_BYTES;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const findings = [];
  const skipped = [];
  const notChecked = (reason) => ({ rootDir, filesScanned: 0, findings, skipped, verdict: 'NOT CHECKED', reason, summary: { filesScanned: 0, blocked: 0, advisory: 0, skipped: skipped.length } });
  if (typeof rootDir !== 'string' || rootDir.trim() === '') return notChecked('invalid-directory-path');

  let realRoot; let rootEntries;
  try { realRoot = fs.realpathSync(rootDir); rootEntries = fs.readdirSync(realRoot, { withFileTypes: true }); }
  catch (err) { return notChecked(err && err.code ? err.code : 'unreadable-directory'); }

  const queue = [{ dir: realRoot, relPrefix: '', depth: 0, entries: rootEntries }];
  let filesScanned = 0;
  while (queue.length > 0 && filesScanned < maxFiles) {
    const { dir, relPrefix, depth, entries: pre } = queue.shift();
    if (depth > maxDepth) { skipped.push({ path: relPrefix || '.', reason: 'max-depth' }); continue; }
    let entries = pre;
    if (!entries) {
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { skipped.push({ path: relPrefix || '.', reason: err && err.code ? err.code : 'readdir-error' }); continue; }
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (filesScanned >= maxFiles) break;
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      const full = path.join(dir, entry.name);
      if (!isContainedInRoot(realRoot, full)) { skipped.push({ path: rel, reason: 'outside-root' }); continue; }
      if (entry.isSymbolicLink()) { skipped.push({ path: rel, reason: 'symlink-rejected' }); continue; }
      if (entry.isDirectory()) {
        if (isExcludedDir(entry.name)) continue;
        try {
          const realSub = fs.realpathSync(full);
          if (!isContainedInRoot(realRoot, realSub)) skipped.push({ path: rel, reason: 'outside-root' });
          else queue.push({ dir: realSub, relPrefix: rel, depth: depth + 1, entries: null });
        } catch (err) { skipped.push({ path: rel, reason: err && err.code ? err.code : 'dir-realpath-error' }); }
      } else if (entry.isFile()) {
        const kind = classifyIacFile(entry.name);
        if (!kind) continue;
        const read = readRegularFileNoFollow(full, maxFileBytes);
        if (!read.ok) { skipped.push({ path: rel, reason: read.reason }); continue; }
        const standingOpts = extractStandingOpts(opts);
        const res = kind === 'dockerfile' ? scanDockerfile(read.content, rel, standingOpts) : scanK8sManifest(read.content, rel, standingOpts);
        if (kind === 'yaml' && !res.isK8sOrCompose) continue;
        filesScanned += 1;
        findings.push(...res.findings);
      }
    }
  }

  if (filesScanned === 0) {
    return notChecked(skipped.length > 0
      ? 'No readable Kubernetes, Compose, or Dockerfile IaC files scanned (candidates skipped or refused)'
      : 'No Kubernetes, Docker Compose, or Dockerfile IaC files found');
  }
  const blocked = findings.filter((f) => f.standing === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.standing === 'ADVISORY').length;
  return { rootDir, filesScanned, findings, skipped, verdict: computeVerdict(findings), reason: null, summary: { filesScanned, blocked, advisory, skipped: skipped.length } };
}

module.exports = { IAC_PROVER_RULES, scanK8sManifest, scanDockerfile, scanIacDirectory };
