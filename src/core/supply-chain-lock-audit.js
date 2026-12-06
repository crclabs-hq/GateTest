'use strict';

/** Offline Polyglot Lockfile & Install-Script Supply-Chain Auditor + Ed25519 DSSE v1 Attestation. */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const PKG_VERSION = require('../../package.json').version;
const { scanPackageManifest, scanPackageLock } = require('./pkg-supply-chain-prover');
const { analyzeLockfileContents } = require('./license-graph');
const { isExcludedDirAt } = require('./walk-excludes');
const { isUnjudgedLockfile } = require('./lockfile-resolved-judge');
const { parseJsonText } = require('./json-text');
const { isUnreadLockfile, requirementsLock, unlockedReason } = require('./supply-chain/lock-presence');
const { parsePnpmLock } = require('./lockfiles/pnpm-lock');
const { parseYarnLock } = require('./lockfiles/yarn-lock');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const SUPPLY_CHAIN_PREDICATE_TYPE = 'https://gatetest.io/attestations/supply-chain-lock-audit/v1';
const TARGET_MANIFESTS = new Set(['package.json', 'package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'requirements.txt', 'pyproject.toml', 'Cargo.toml', 'go.mod', 'composer.json', 'Gemfile', 'pom.xml']);
const LOCKFILE_NAMES = new Set(['package-lock.json', 'pnpm-lock.yaml', 'yarn.lock', 'composer.lock', 'Cargo.lock', 'go.mod', 'go.sum', 'poetry.lock', 'requirements.txt']);
const VALID_VERDICTS = new Set(['PASSED', 'BLOCKED', 'ADVISORY', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const DEFAULT_MAX_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DEPTH = 12;
const DEFAULT_MAX_FILES = 500;
const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const isInsideRoot = (root, target) => target === root || target.startsWith(root + path.sep);
const isPlainObj = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const findLine = (raw, needle) => { const i = String(raw || '').split(/\r?\n/).findIndex((l) => l.includes(needle)); return i === -1 ? 1 : i + 1; };

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64 || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function safeEqualText(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8'); const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
}

function readFileNoFollow(filePath, realRoot, maxBytes) {
  let fd;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (stat.size > maxBytes) return { ok: false, reason: `exceeds-${maxBytes}-bytes` };
    if (!isInsideRoot(realRoot, fs.realpathSync(filePath))) return { ok: false, reason: 'path-escapes-root' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8') };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-refused' : (err && err.code) || 'read-error' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* error-ok: fd close */ } }
  }
}

const COMPOSER_PLATFORM_RE = /^(?:ext-|lib-|php(?:$|[-])|composer(?:-(?:plugin|runtime)-api)?$|hhvm$)/i;
const CARGO_DEP_SEC_RE = /^(?:(?:workspace|target\.[^.\]]+)\.)?(?:dev-|build-)?dependencies(?:\.|$)|^patch\./i;
const HEX40_REV_RE = /\brev\s*=\s*["'][0-9a-f]{40}["']/i;
const GEM_HEX40_REF_RE = /(?:\bref|\bcommit)\s*:\s*['"][0-9a-f]{40}['"]/i;

function scanJsonWildcards(content, rel, sections, ecosystem, findings, workspacePkgNames = null) {
  let obj;
  try { obj = parseJsonText(content); } catch { return; /* error-ok: invalid json handled by prover */ }
  if (!isPlainObj(obj)) return;
  const bundled = new Set([...(Array.isArray(obj.bundledDependencies) ? obj.bundledDependencies : []), ...(Array.isArray(obj.bundleDependencies) ? obj.bundleDependencies : [])]);
  for (const sec of sections) {
    if (!isPlainObj(obj[sec])) continue;
    for (const [pkg, spec] of Object.entries(obj[sec])) {
      if (typeof spec !== 'string') continue;
      const trimmed = spec.trim();
      if (trimmed !== '*' && trimmed.toLowerCase() !== 'latest') continue;
      if (ecosystem === 'composer' && COMPOSER_PLATFORM_RE.test(pkg)) continue;
      if (ecosystem === 'npm' && trimmed === '*' && (bundled.has(pkg) || (workspacePkgNames && workspacePkgNames.has(pkg)))) continue;
      findings.push({
        ruleId: 'dependencies:wildcard-dependency', rule: 'dependencies:wildcard-dependency', cwe: 'CWE-829',
        verdict: 'ADVISORY', severity: 'warning', ecosystem, file: rel, line: findLine(content, `${JSON.stringify(pkg)}:`),
        package: pkg, evidence: { package: pkg, section: sec, spec: trimmed },
        message: `Dependency "${pkg}" in ${rel} uses unpinned wildcard version "${trimmed}"`,
        remediation: 'Pin the dependency to an explicit version range backed by a lockfile.',
      });
    }
  }
}

function cargoTableBody(lines, idx) {
  let start = idx;
  while (start > 0 && !/^\[[^\]]+\]$/.test(lines[start].replace(/#.*$/, '').trim())) start -= 1;
  let body = '';
  for (let j = start + 1; j < lines.length; j += 1) {
    const c = lines[j].replace(/#.*$/, '').trim();
    if (/^\[[^\]]+\]$/.test(c)) break;
    body += `${c}\n`;
  }
  return body;
}

function gemStatementBody(lines, idx) {
  let start = idx;
  while (start > 0 && /[,\\]\s*$/.test(lines[start - 1].replace(/#.*$/, '').trim())) start -= 1;
  let body = lines[start].replace(/#.*$/, '').trim();
  for (let j = start + 1; j < lines.length && /[,\\]\s*$/.test(body); j += 1) {
    const next = lines[j].replace(/#.*$/, '').trim();
    if (!next) break;
    body += ` ${next}`;
  }
  return body;
}

function scanPolyglotManifest(kind, content, rel, findings) {
  const push = (rule, verdict, ecosystem, line, message, remediation, evidence) => findings.push({
    ruleId: rule, rule, cwe: rule.includes('cleartext') ? 'CWE-354' : 'CWE-829',
    verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', ecosystem, file: rel, line, evidence, message, remediation,
  });
  const lines = String(content || '').split(/\r?\n/);
  let cargoSec = '';
  let inMavenRepo = false;
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1; const raw = lines[i];
    const clean = kind === 'go.mod' ? raw.replace(/\/\/.*$/, '').trim() : (kind === 'pom.xml' ? raw.trim() : raw.replace(/#.*$/, '').trim());
    if (!clean) continue;
    if (kind === 'Cargo.toml') {
      const secM = /^\[([^\]]+)\]$/.exec(clean);
      if (secM) { cargoSec = secM[1].trim(); continue; }
      if (!CARGO_DEP_SEC_RE.test(cargoSec)) continue;
      const isSubtable = /(?:^|\.)(?:(?:dev-|build-)?dependencies|patch\.(?:"[^"]+"|'[^']+'|[^."'\]]+))\.(?:"[^"]+"|'[^']+'|[^."'\]]+)$/i.test(cargoSec);
      const tableBody = isSubtable && !clean.includes('{') ? cargoTableBody(lines, i) : clean;
      const httpM = /\b(?:git|registry)\s*=\s*["'](http:\/\/[^"']+)["']/i.exec(clean);
      if (httpM) push('dependencies:cleartext-registry-url', 'BLOCKED', 'cargo', lineNo, `Cargo dependency in ${rel} uses cleartext URL ${httpM[1]}`, 'Switch dependency source to HTTPS.', { url: httpM[1] });
      else if (/\bgit\s*=\s*["']([^"']+)["']/i.test(clean) && !HEX40_REV_RE.test(tableBody)) push('dependencies:unpinned-vcs-dep', 'BLOCKED', 'cargo', lineNo, `Cargo git dependency in ${rel} lacks a 40-char commit rev`, 'Pin Cargo git dependencies with rev = "<40-char-sha>".', { line: clean });
      if (/^[A-Za-z0-9_-]+\s*=\s*(?:["']\*["']|\{[^}]*\bversion\s*=\s*["']\*["'])/.test(clean) && !/\bpath\s*=/.test(tableBody) && !HEX40_REV_RE.test(tableBody)) {
        push('dependencies:wildcard-dependency', 'ADVISORY', 'cargo', lineNo, `Cargo dependency in ${rel} uses wildcard "*" version`, 'Pin crate versions explicitly in Cargo.toml.', { line: clean });
      }
    } else if (kind === 'go.mod') {
      const httpM = /(http:\/\/\S+)/i.exec(clean);
      if (httpM) push('dependencies:cleartext-registry-url', 'BLOCKED', 'go', lineNo, `Go module directive in ${rel} references cleartext URL ${httpM[1]}`, 'Use HTTPS module paths and checksums.', { url: httpM[1] });
    } else if (kind === 'Gemfile') {
      const httpM = /['"](http:\/\/[^'"]+)['"]/i.exec(clean);
      if (httpM) push('dependencies:cleartext-registry-url', 'BLOCKED', 'rubygems', lineNo, `Gemfile in ${rel} uses cleartext source ${httpM[1]}`, 'Use https:// gem sources.', { url: httpM[1] });
      else if (/\bgit\s*:\s*['"][^'"]+['"]/.test(clean) && !GEM_HEX40_REF_RE.test(gemStatementBody(lines, i))) push('dependencies:unpinned-vcs-dep', 'BLOCKED', 'rubygems', lineNo, `Gemfile git dependency in ${rel} lacks a 40-char commit ref`, 'Pin git gems using ref: "<40-char-sha>".', { line: clean });
    } else if (kind === 'pom.xml') {
      for (const m of clean.matchAll(/<(\/?)(?:plugin)?repository(?:\s[^>]*)?>|<url(?:\s[^>]*)?>\s*(http:\/\/[^<\s]+)\s*<\/url>/gi)) {
        if (m[2]) { if (inMavenRepo) push('dependencies:cleartext-registry-url', 'BLOCKED', 'maven', lineNo, `Maven repository in ${rel} uses cleartext URL ${m[2]}`, 'Use HTTPS Maven repositories.', { url: m[2] }); }
        else if (!m[0].endsWith('/>')) inMavenRepo = m[1] !== '/';
      }
      if (/<version>\s*(?:LATEST|RELEASE)\s*<\/version>/i.test(clean)) push('dependencies:wildcard-dependency', 'ADVISORY', 'maven', lineNo, `Maven dependency in ${rel} uses floating LATEST/RELEASE version`, 'Pin explicit Maven artifact versions.', { line: clean });
    }
  }
}

function mapLockfileFindings(lockReport, strictIntegrity) {
  return (lockReport.findings || []).map((f) => {
    if (f.evidence && (f.evidence.issue === 'cleartext-http-resolved' || f.evidence.issue === 'cleartext-git-transport')) {
      return { ...f, ruleId: 'dependencies:cleartext-registry-url', rule: 'dependencies:cleartext-registry-url', verdict: 'BLOCKED', severity: 'error' };
    }
    const verdict = strictIntegrity ? 'BLOCKED' : 'ADVISORY';
    return { ...f, ruleId: 'dependencies:missing-lockfile-integrity', rule: 'dependencies:missing-lockfile-integrity', verdict, severity: strictIntegrity ? 'error' : 'warning' };
  });
}

function walkSupplyChainDir(targetDir, opts) {
  const notChecked = []; const files = new Map(); const unreadLockfiles = [];
  if (typeof targetDir !== 'string' || !targetDir.trim()) return { ok: false, reason: 'Invalid or empty target directory', files, notChecked: [{ file: '.', reason: 'invalid-target-dir' }] };
  let realRoot; let rootEntries;
  try { realRoot = fs.realpathSync(targetDir); rootEntries = fs.readdirSync(realRoot, { withFileTypes: true }); }
  catch (err) { const code = (err && err.code) || 'unreadable-directory'; return { ok: false, reason: `Unreadable target directory (${code})`, files, notChecked: [{ file: '.', reason: code }] }; }
  const maxBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : DEFAULT_MAX_BYTES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : DEFAULT_MAX_DEPTH;
  const maxFiles = typeof opts.maxFiles === 'number' ? opts.maxFiles : DEFAULT_MAX_FILES;
  const visited = new Set([realRoot]);
  const queue = [{ dir: realRoot, ancestors: [], depth: 0, pre: rootEntries }];
  while (queue.length > 0 && files.size < maxFiles) {
    const { dir, ancestors, depth, pre } = queue.shift();
    let entries = pre;
    if (!entries) {
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { notChecked.push({ file: ancestors.join('/') || '.', reason: (err && err.code) || 'readdir-error' }); continue; }
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const ent of entries) {
      if (files.size >= maxFiles) break;
      const full = path.join(dir, ent.name); const rel = [...ancestors, ent.name].join('/');
      const isTarget = TARGET_MANIFESTS.has(ent.name) || LOCKFILE_NAMES.has(ent.name);
      if (ent.isSymbolicLink()) { if (isTarget || !isExcludedDirAt(ancestors, ent.name)) notChecked.push({ file: rel, reason: 'symlink-refused' }); continue; }
      if (ent.isDirectory()) {
        if (depth >= maxDepth || isExcludedDirAt(ancestors, ent.name)) continue;
        try {
          const sub = fs.realpathSync(full);
          if (!isInsideRoot(realRoot, sub)) { notChecked.push({ file: rel, reason: 'path-escapes-root' }); continue; }
          if (!visited.has(sub)) { visited.add(sub); queue.push({ dir: sub, ancestors: [...ancestors, ent.name], depth: depth + 1, pre: null }); }
        } catch (err) { notChecked.push({ file: rel, reason: (err && err.code) || 'realpath-error' }); }
        continue;
      }
      if (ent.isFile() && isUnreadLockfile(ent.name)) unreadLockfiles.push({ file: rel, name: ent.name });
      if (!ent.isFile() || !isTarget) continue;
      const res = readFileNoFollow(full, realRoot, maxBytes);
      if (!res.ok) notChecked.push({ file: rel, reason: res.reason });
      else files.set(rel, { name: ent.name, content: res.content });
    }
  }
  return { ok: true, realRoot, files, notChecked, unreadLockfiles };
}

function buildMarkdownReport(r) {
  const lines = [
    `# Supply-Chain Lockfile Audit — ${r.verdict}`, '',
    `- **Verdict:** ${r.verdict} (exitCode=${r.exitCode}) | **Strict Integrity:** ${r.strictIntegrity ? 'enabled' : 'disabled'}`,
    `- **Files Scanned:** ${r.scannedFiles.length} (${r.summary.manifestsScanned} manifests, ${r.summary.lockfilesScanned} lockfiles)`,
    `- **Findings:** ${r.summary.total} total (${r.summary.blocked} BLOCKED, ${r.summary.advisory} ADVISORY)`,
    `- **Supply-Chain Digest (SHA-256):** \`${r.supplyChainDigestSha256}\``,
  ];
  if (r.licenseSummary) lines.push(`- **License Risk Summary:** ${r.licenseSummary.totalPackages} packages (strong-copyleft: ${r.licenseSummary.strongCopyleft}, weak-copyleft: ${r.licenseSummary.weakCopyleft}, permissive: ${r.licenseSummary.permissive})`);
  if (r.notChecked.length > 0) lines.push(`- **Not Checked:** ${r.notChecked.map((n) => `${n.file} (${n.reason})`).join(', ')}`);
  if (r.findings.length > 0) { lines.push('', '## Findings'); for (const f of r.findings) lines.push(`- [${f.verdict}] \`${f.ruleId}\` (${f.file}:${f.line || 1}): ${f.message}`); }
  return `${lines.join('\n')}\n`;
}

function signSupplyChainStatement(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got "${privKey.asymmetricKeyType}"`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifySupplyChainDsse(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, status: 'invalid', reason });
  if (!isPlainObj(dsseEnvelope) || !publicKeyPem) return fail('DSSE envelope and Ed25519 public key PEM are required');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf || !Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('Invalid DSSE payload or missing signatures');
  let pubKey; let expectedKeyId;
  try {
    pubKey = typeof publicKeyPem === 'object' && publicKeyPem.type === 'public' ? publicKeyPem : crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const matching = dsseEnvelope.signatures.filter((s) => isPlainObj(s) && safeEqualText(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail('No signature matches trusted public keyId');
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  if (!matching.some((s) => { const b = decodeStrictBase64(s.sig); return Boolean(b && b.length === 64 && crypto.verify(null, pae, pubKey, b)); })) return fail('Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid JSON payload: ${err.message}`); }
  if (!isPlainObj(statement) || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== SUPPLY_CHAIN_PREDICATE_TYPE) return fail('Invalid in-toto Statement type or predicateType');
  const subj = Array.isArray(statement.subject) && statement.subject[0]; const pred = statement.predicate;
  if (!isPlainObj(subj) || !isPlainObj(subj.digest) || !isPlainObj(pred) || !VALID_VERDICTS.has(pred.verdict)) return fail('Malformed attestation subject or predicate');
  if (!SHA256_HEX_RE.test(String(pred.supplyChainDigestSha256 || '')) || !safeEqualText(subj.digest.sha256, pred.supplyChainDigestSha256)) return fail('Subject digest does not match predicate supplyChainDigestSha256');
  if (pred.verdict === 'PASSED' && (!Array.isArray(pred.scannedFiles) || pred.scannedFiles.length === 0 || (pred.summary && pred.summary.blocked > 0))) return fail('Honesty violation: PASSED verdict inconsistent with scanned files or findings');
  return { verified: true, ok: true, status: 'verified', keyId: expectedKeyId, verdict: pred.verdict, supplyChainDigestSha256: pred.supplyChainDigestSha256, statement, reason: `DSSE v1 Ed25519 supply-chain attestation verified (verdict=${pred.verdict})` };
}

function collectWorkspacePkgNames(files, realRoot) {
  const names = new Set(); const scopes = new Set(); let wsPatterns = [];
  for (const [rel, { name, content }] of files.entries()) {
    if (name !== 'package.json') continue;
    try {
      const o = parseJsonText(content);
      if (!isPlainObj(o)) continue;
      if (typeof o.name === 'string' && o.name.trim()) {
        const n = o.name.trim(); names.add(n);
        if (n.startsWith('@') && n.includes('/')) scopes.add(n.slice(0, n.indexOf('/') + 1));
      }
      if (rel === 'package.json') {
        const raw = Array.isArray(o.workspaces) ? o.workspaces : (isPlainObj(o.workspaces) && Array.isArray(o.workspaces.packages) ? o.workspaces.packages : []);
        wsPatterns = raw.filter((p) => typeof p === 'string' && p.endsWith('/*'));
      }
    } catch { /* error-ok: invalid json handled below */ }
  }
  if (realRoot && scopes.size > 0 && wsPatterns.length > 0) {
    for (const pat of wsPatterns) {
      const base = pat.slice(0, -2); const prefix = base.replace(/\//g, '-');
      try {
        const realDir = fs.realpathSync(path.join(realRoot, base));
        if (realDir !== realRoot && !realDir.startsWith(realRoot + path.sep)) continue;
        for (const ent of fs.readdirSync(realDir, { withFileTypes: true })) {
          if (!ent.isDirectory()) continue;
          for (const sc of scopes) { names.add(`${sc}${ent.name}`); names.add(`${sc}${prefix}-${ent.name}`); }
        }
      } catch { /* error-ok: workspace glob dir absent */ }
    }
  }
  return names;
}

function auditSupplyChainDir(targetDir, opts = {}) {
  const strictIntegrity = opts.strictIntegrity === true;
  const walked = walkSupplyChainDir(targetDir, opts);
  const scannedFiles = []; const findings = []; const notChecked = [...walked.notChecked]; const licenseFilesMap = {};
  let manifestsScanned = 0; let lockfilesScanned = 0; const hostNotJudged = [];
  for (const u of walked.unreadLockfiles || []) notChecked.push({ file: u.file, reason: LOCKFILE_NAMES.has(u.name) ? `${u.name} is present and not read by this auditor (its licences are; resolved sources and integrity are not judged)` : `lockfile format ${u.name} is present and not read by this auditor` });
  const workspacePkgNames = collectWorkspacePkgNames(walked.files, walked.realRoot);
  for (const [rel, { name, content }] of [...walked.files.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1))) {
    if (LOCKFILE_NAMES.has(name) || name === 'package.json' || name === 'composer.json' || name === 'Cargo.toml') licenseFilesMap[rel] = content;
    if (!TARGET_MANIFESTS.has(name)) continue;
    if (name === 'package-lock.json') {
      const lockRes = scanPackageLock(content, { filePath: rel });
      if (lockRes.verdict === 'NOT CHECKED') { notChecked.push({ file: rel, reason: lockRes.reason || 'unparseable-lockfile' }); continue; }
      scannedFiles.push(rel); lockfilesScanned += 1; findings.push(...mapLockfileFindings(lockRes, strictIntegrity));
    } else if (isUnjudgedLockfile(name)) {
      const res = name === 'yarn.lock' ? parseYarnLock(content) : parsePnpmLock(content);
      if (!res.ok) { notChecked.push({ file: rel, reason: `${name} unreadable: ${res.reason}` }); continue; }
      scannedFiles.push(rel); lockfilesScanned += 1; hostNotJudged.push(rel);
      notChecked.push({ file: rel, reason: 'lockfile read for packages and licences; resolved hosts and integrity are not judged by this auditor' });
    } else if (name === 'package.json' || name === 'composer.json' || name === 'requirements.txt' || name === 'pyproject.toml') {
      const manRes = scanPackageManifest(content, { filePath: rel });
      if (manRes.verdict === 'NOT CHECKED') { notChecked.push({ file: rel, reason: manRes.reason || 'unparseable-manifest' }); continue; }
      scannedFiles.push(rel); manifestsScanned += 1; findings.push(...manRes.findings);
      if (name === 'requirements.txt' && requirementsLock(content) === 'hash-locked') lockfilesScanned += 1;
      if (name === 'package.json') scanJsonWildcards(content, rel, ['dependencies', 'devDependencies', 'optionalDependencies'], 'npm', findings, workspacePkgNames);
      if (name === 'composer.json') scanJsonWildcards(content, rel, ['require', 'require-dev'], 'composer', findings);
    } else {
      scannedFiles.push(rel); if (name === 'go.mod') lockfilesScanned += 1; else manifestsScanned += 1;
      scanPolyglotManifest(name, content, rel, findings);
    }
  }
  let licenseSummary = null;
  if ([...walked.files.values()].some((f) => LOCKFILE_NAMES.has(f.name)) && opts.includeLicenseSummary !== false) {
    const lg = analyzeLockfileContents(licenseFilesMap, { appName: walked.realRoot ? path.basename(walked.realRoot) : 'project' });
    licenseSummary = { status: lg.status, totalPackages: lg.summary.totalPackages, strongCopyleft: lg.summary.strongCopyleft, weakCopyleft: lg.summary.weakCopyleft, permissive: lg.summary.permissive, missingOrUnknown: lg.summary.missingOrUnknown, ecosystems: lg.ecosystems };
  }
  const blocked = findings.filter((f) => f.verdict === 'BLOCKED').length;
  const advisory = findings.filter((f) => f.verdict === 'ADVISORY').length;
  // Zero lockfiles read proves nothing about pinned dependencies: a clean manifest-only pass is NOT CHECKED, never PASSED.
  // A repo that declares no dependency has nothing to lock and keeps its pass.
  const unlocked = walked.ok && scannedFiles.length > 0 && lockfilesScanned === 0 && blocked === 0 && advisory === 0
    ? unlockedReason(walked.files, walked.unreadLockfiles.map((u) => u.file), notChecked, manifestsScanned) : { ok: true };
  const noLockfileRead = !unlocked.ok;
  // A yarn/pnpm lockfile is read but not host- or integrity-judged (lockfile-resolved-judge.js): it never carries a clean report to PASSED.
  const unjudgedOnly = walked.ok && hostNotJudged.length > 0 && blocked === 0 && advisory === 0;
  const verdict = (!walked.ok || scannedFiles.length === 0 || noLockfileRead || unjudgedOnly) ? 'NOT CHECKED' : (blocked > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : 'PASSED'));
  const exitCode = verdict === 'BLOCKED' ? 1 : (verdict === 'NOT CHECKED' ? 2 : 0);
  const summary = { total: findings.length, blocked, advisory, manifestsScanned, lockfilesScanned, notCheckedCount: notChecked.length };
  const supplyChainDigestSha256 = sha256(canonicalJson({ verdict, strictIntegrity, scannedFiles, notChecked, summary, licenseSummary, findings }));
  const report = {
    verdict, status: verdict, ok: verdict === 'PASSED', exitCode, strictIntegrity,
    ...(verdict === 'NOT CHECKED' ? { reason: walked.reason || (noLockfileRead ? unlocked.reason : (unjudgedOnly ? `Resolved host not judged for ${hostNotJudged.join(', ')}` : 'No supported manifests or lockfiles found')) } : {}),
    scannedFiles, notChecked, findings, summary, licenseSummary, supplyChainDigestSha256, dsse: null,
  };
  if (opts.privateKeyPem) {
    const subjectName = opts.subjectName || (walked.realRoot ? path.basename(walked.realRoot) : 'supply-chain');
    report.dsse = signSupplyChainStatement({
      _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: subjectName, digest: { sha256: supplyChainDigestSha256 } }],
      predicateType: SUPPLY_CHAIN_PREDICATE_TYPE,
      predicate: { timestamp: opts.timestamp || new Date().toISOString(), verdict, strictIntegrity, supplyChainDigestSha256, scannedFiles, notChecked, summary, licenseSummary, findings, engine: { name: 'gatetest', version: PKG_VERSION } },
    }, opts.privateKeyPem);
  }
  report.markdownReport = buildMarkdownReport(report);
  return report;
}

module.exports = { SUPPLY_CHAIN_PREDICATE_TYPE, auditSupplyChainDir, verifySupplyChainDsse };
