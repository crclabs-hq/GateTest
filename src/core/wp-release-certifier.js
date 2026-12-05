'use strict';

/**
 * WordPress.org Reinstatement & Pre-Release Security Certifier (`wp-release-certifier.js`).
 * Reuses `ast-php.js`, `ast-php-lexer.js`, `wp-diff-auditor.js`, `license-graph.js`,
 * `merge-attestation.js`, `report-provenance.js`, and `walk-excludes.js`.
 */

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { analyzePhpWordPress } = require('./ast-php');
const { tokenizePhp } = require('./ast-php-lexer');
const { auditWordPressPluginDiff } = require('./wp-diff-auditor');
const { classifySpdxLicense } = require('./license-graph');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt } = require('./walk-excludes');
const { hasBlockingStanding } = require('./rule-standing-gate');
const { createShipScope, isSideEffectFreeAtLoad, hasHostLoadGuard } = require('./wp-ship-scope');
const { collectPluginAuthContext } = require('./ast-php-wp-authz');

const CERTIFICATION_PREDICATE_TYPE = 'https://gatetest.io/attestations/wp-release-certification/v1';
const WP_CERT_MAX_FILES = 100000;
const VALID_VERDICTS = new Set(['PASSED', 'ADVISORY', 'BLOCKED', 'NOT CHECKED']);
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MANIFEST_NAMES = new Set(['readme.txt', 'composer.json']);
const LICENSE_URI_MAP = [
  [/gnu\.org\/licenses\/(?:old-licenses\/)?gpl-2\.0(?:\.html|\/|$)/i, 'GPL-2.0-only'],
  [/gnu\.org\/licenses\/gpl-3\.0(?:\.html|\/|$)/i, 'GPL-3.0-only'],
  [/gnu\.org\/licenses\/(?:old-licenses\/)?lgpl-2\.1(?:\.html|\/|$)/i, 'LGPL-2.1-only'],
  [/gnu\.org\/licenses\/lgpl-3\.0(?:\.html|\/|$)/i, 'LGPL-3.0-only'],
  [/gnu\.org\/licenses\/agpl-3\.0(?:\.html|\/|$)/i, 'AGPL-3.0-only'],
  [/apache\.org\/licenses\/LICENSE-2\.0(?:\.html|\.txt|\/|$)/i, 'Apache-2.0'],
  [/opensource\.org\/licenses\/MIT(?:\.php|\/|$)/i, 'MIT'],
  [/mozilla\.org\/MPL\/2\.0(?:\/|$)/i, 'MPL-2.0'],
];
const ABSPATH_GUARDS = new Set(['abspath', 'wpinc', 'wp_uninstall_plugin']);
const DEBUG_DEFINE_CONSTS = new Set(['wp_debug_display', 'wp_debug', 'wp_debug_log']);
const GPL_COMPAT_IDS = new Set('GPL-2.0-only GPL-2.0-or-later GPL-3.0-only GPL-3.0-or-later LGPL-2.1-only LGPL-2.1-or-later LGPL-3.0-only LGPL-3.0-or-later AGPL-3.0-only AGPL-3.0-or-later MIT MIT-0 ISC 0BSD BSD-2-Clause BSD-3-Clause Apache-2.0 MPL-2.0 Unlicense CC0-1.0 Zlib'.split(' '));

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const errCode = (err, fallback) => (err && err.code ? err.code : fallback);
const isSafeRelPath = (rel) => typeof rel === 'string' && rel.length > 0 && !rel.includes('\0')
  && !/^(?:[/\\]|[a-zA-Z]:)/.test(rel) && !rel.split(/[\\/]/).some((s) => s === '..' || s === '');
const isContainedInRoot = (root, target) => {
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
};
const decodeStrictBase64 = (b64) => {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
};
const safeHexEqual = (a, b) => {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const bufA = Buffer.from(a, 'utf8'); const bufB = Buffer.from(b, 'utf8');
  return bufA.length === bufB.length && crypto.timingSafeEqual(bufA, bufB);
};

function assertNotSymlink(targetPath, label) {
  try {
    if (fs.lstatSync(targetPath).isSymbolicLink()) { const e = new Error(`Refusing symlink at ${label}`); e.code = 'ELOOP'; throw e; }
  } catch (err) { if (err && err.code !== 'ENOENT') throw err; }
}

function readRegularFileNoFollow(filePath, maxBytes) {
  let fd = null;
  try {
    fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, reason: 'not-regular-file' };
    if (st.size > maxBytes) return { ok: false, reason: 'file-too-large' };
    return { ok: true, content: fs.readFileSync(fd, 'utf8'), bytes: st.size };
  } catch (err) {
    return { ok: false, reason: err && err.code === 'ELOOP' ? 'symlink-rejected' : errCode(err, 'read-error') };
  } finally {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
  }
}

function collectPluginFiles(pluginDir, opts = {}) {
  const maxBytes = typeof opts.maxFileBytes === 'number' ? opts.maxFileBytes : 2 * 1024 * 1024;
  const maxFiles = Number.isInteger(opts.maxFiles) && opts.maxFiles > 0 ? opts.maxFiles : WP_CERT_MAX_FILES;
  const maxDepth = typeof opts.maxDepth === 'number' ? opts.maxDepth : 25;
  const notChecked = []; const phpFiles = []; const manifestFiles = [];
  const fail = (reason) => ({ ok: false, reason, phpFiles, manifestFiles, notChecked: [{ path: '.', reason }], stats: { read: 0, notRead: 0, truncated: false } });
  if (typeof pluginDir !== 'string' || !pluginDir.trim()) return fail('invalid-plugin-directory');
  let rootLstat;
  try { rootLstat = fs.lstatSync(pluginDir); } catch (err) { return fail(errCode(err, 'unreadable-directory')); }
  if (rootLstat.isSymbolicLink()) return fail('symlink-rejected');
  if (!rootLstat.isDirectory()) return fail('not-a-directory');
  let realRoot; let rootEntries;
  try { realRoot = fs.realpathSync(pluginDir); rootEntries = fs.readdirSync(realRoot, { withFileTypes: true }); }
  catch (err) { return fail(errCode(err, 'unreadable-directory')); }
  const queue = [{ dir: realRoot, relPrefix: '', ancestors: [], depth: 0, entries: rootEntries }];
  let totalRead = 0; let truncated = false; let notRead = 0;
  while (queue.length > 0) {
    const { dir, relPrefix, ancestors, depth, entries: pre } = queue.shift();
    if (depth > maxDepth) { notChecked.push({ path: relPrefix || '.', reason: 'max-depth' }); continue; }
    let entries = pre;
    if (!entries) {
      try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
      catch (err) { notChecked.push({ path: relPrefix || '.', reason: errCode(err, 'readdir-error') }); continue; }
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const rel = relPrefix ? `${relPrefix}/${ent.name}` : ent.name;
      const full = path.join(dir, ent.name);
      if (!isSafeRelPath(rel)) { notChecked.push({ path: rel, reason: 'unsafe-path' }); continue; }
      if (!isContainedInRoot(realRoot, full)) { notChecked.push({ path: rel, reason: 'outside-root' }); continue; }
      if (ent.isSymbolicLink()) { notChecked.push({ path: rel, reason: 'symlink-rejected' }); continue; }
      if (ent.isDirectory()) {
        if (isExcludedDirAt(ancestors, ent.name)) continue;
        try {
          const realSub = fs.realpathSync(full);
          if (!isContainedInRoot(realRoot, realSub)) notChecked.push({ path: rel, reason: 'outside-root' });
          else queue.push({ dir: realSub, relPrefix: rel, ancestors: [...ancestors, ent.name], depth: depth + 1, entries: null });
        } catch (err) { notChecked.push({ path: rel, reason: errCode(err, 'dir-realpath-error') }); }
      } else if (ent.isFile()) {
        const low = ent.name.toLowerCase();
        const isPhp = low.endsWith('.php');
        if (!isPhp && !(depth === 0 && MANIFEST_NAMES.has(low))) continue;
        if (truncated || totalRead >= maxFiles) { truncated = true; notRead += 1; continue; }
        const res = readRegularFileNoFollow(full, maxBytes);
        if (!res.ok) { notChecked.push({ path: rel, reason: res.reason }); continue; }
        totalRead += 1;
        const rec = { path: rel, content: res.content, bytes: res.bytes, sha256: sha256(res.content) };
        if (isPhp) phpFiles.push(rec); else manifestFiles.push(rec);
      }
    }
  }
  if (truncated) notChecked.push({ path: '.', reason: `file limit reached (${maxFiles} files read, ${notRead} more matching files not read)` });
  return { ok: true, realRoot, phpFiles, manifestFiles, notChecked, stats: { read: totalRead, notRead, truncated } };
}

function readRootText(root, name) {
  const res = readRegularFileNoFollow(path.join(root, name), 256 * 1024);
  return res.ok ? res.content : '';
}

function inferLicenseFromUri(uri) {
  if (typeof uri !== 'string' || !uri.trim()) return null;
  for (const [re, spdx] of LICENSE_URI_MAP) { if (re.test(uri)) return spdx; }
  return null;
}

function parseReadmeLicense(manifestFiles) {
  const readme = (manifestFiles || []).find((f) => f && typeof f.path === 'string' && f.path.toLowerCase() === 'readme.txt');
  if (!readme || typeof readme.content !== 'string') return { license: null, licenseUri: null, source: null };
  let license = null; let licenseUri = null;
  for (const raw of readme.content.slice(0, 8192).split(/\r?\n/)) {
    if (/^\s*==(?!=)/.test(raw)) break;
    const trimmed = raw.trim();
    const low = trimmed.toLowerCase();
    if (!license && low.startsWith('license:')) { const v = trimmed.slice(8).trim(); if (v) license = v; }
    else if (!licenseUri && low.startsWith('license uri:')) { const v = trimmed.slice(12).trim(); if (v) licenseUri = v; }
  }
  return { license, licenseUri, source: readme.path };
}

function resolveLicenseDeclaration(phpLic, phpUri, phpFile, readme) {
  if (phpLic) return { license: phpLic, licenseUri: phpUri || readme.licenseUri, licenseSource: phpFile };
  if (readme.license) return { license: readme.license, licenseUri: phpUri || readme.licenseUri, licenseSource: readme.source };
  const fromPhpUri = inferLicenseFromUri(phpUri);
  if (fromPhpUri) return { license: fromPhpUri, licenseUri: phpUri, licenseSource: phpFile };
  const fromReadmeUri = inferLicenseFromUri(readme.licenseUri);
  if (fromReadmeUri) return { license: fromReadmeUri, licenseUri: readme.licenseUri, licenseSource: readme.source };
  return { license: null, licenseUri: phpUri || readme.licenseUri, licenseSource: null };
}

function parsePluginHeaders(phpFiles, manifestFiles = []) {
  const ordered = [...phpFiles].sort((a, b) => (a.path.includes('/') - b.path.includes('/')) || a.path.localeCompare(b.path));
  const readme = parseReadmeLicense(manifestFiles);
  for (const file of ordered) {
    const lines = file.content.slice(0, 8192).split(/\r?\n/);
    const readField = (label) => {
      const prefix = `${label.toLowerCase()}:`;
      for (const raw of lines) {
        const cleaned = raw.replace(/^\s*(?:\/\*+|\*+|\/\/|#)?\s*/, '');
        if (cleaned.toLowerCase().startsWith(prefix)) { const val = cleaned.slice(prefix.length).replace(/\*\/\s*$/, '').trim(); if (val) return val; }
      }
      return null;
    };
    const pluginName = readField('Plugin Name');
    if (pluginName) {
      const lic = resolveLicenseDeclaration(readField('License'), readField('License URI'), file.path, readme);
      return { mainFile: file.path, pluginName, version: readField('Version'), requiresPhp: readField('Requires PHP'), ...lic };
    }
  }
  const lic = resolveLicenseDeclaration(null, null, null, readme);
  return { mainFile: ordered[0] ? ordered[0].path : null, pluginName: null, version: null, requiresPhp: null, ...lic };
}

function checkLicenseCompatibility(rawLicense) {
  if (!rawLicense) return { compatible: false, normalized: null, reason: 'Missing License header' };
  // The spellings WordPress plugins actually use: "GPLv2 or later", "GPL v2 or later", "GPL-2.0+",
  // "GPL2", "GNU General Public License v2 or later", "GPL version 3". LGPL and AGPL are untouched
  // (no word boundary before their "GPL"). Already-canonical SPDX ids map to themselves.
  const GPL_WORD = String.raw`\b(?:GNU\s+)?(?:General\s+Public\s+License|GPL)[\s-]*(?:v|version\s*)?([23])(?:\.0)?`;
  const normRaw = rawLicense
    .replace(new RegExp(`${GPL_WORD}[\\s-]*(?:\\+|or[\\s-]+(?:any[\\s-]+)?later(?:[\\s-]+version)?)`, 'gi'), (_, v) => `GPL-${v}.0-or-later`)
    .replace(new RegExp(`${GPL_WORD}(?:[\\s-]*only)?(?![\\w.-]*or-later)\\b`, 'gi'), (_, v) => `GPL-${v}.0-only`)
    .trim();
  const parsed = classifySpdxLicense(normRaw);
  const compatible = parsed.identifiers.length > 0 && parsed.identifiers.every((id) => GPL_COMPAT_IDS.has(id));
  return { compatible, normalized: parsed.normalized, reason: compatible ? 'GPL-compatible license verified' : `License "${rawLicense}" is not verified as GPL-compatible` };
}

function analyzePhpHygiene(fileRec, advisoryFindings, shipScope) {
  // Test code and paths the release excludes (.distignore, export-ignore) are not shipped.
  if (shipScope && shipScope.isNotShipped(fileRec.path)) return;
  const tokens = tokenizePhp(fileRec.content);
  if (tokens.length === 0) return;
  const pushAdv = (line, ruleId, message, remediation) => advisoryFindings.push({
    file: fileRec.path, line, ruleId, severity: 'warning', blocking: false, message, remediation,
  });
  const isStub = path.posix.basename(fileRec.path).toLowerCase() === 'index.php' && tokens.length <= 2;
  if (!isStub && !hasHostLoadGuard(tokens) && !isSideEffectFreeAtLoad(fileRec.content) && !tokens.some((t) => (t.type === 'ident' || t.type === 'string') && ABSPATH_GUARDS.has(t.value.toLowerCase()))) {
    pushAdv(1, 'wp-cert:missing-abspath-guard', `PHP file "${fileRec.path}" lacks a direct-access ABSPATH guard`,
      "Add \"if ( ! defined( 'ABSPATH' ) ) { exit; }\" immediately after the opening <?php tag.");
  }
  for (let i = 0; i < tokens.length - 3; i += 1) {
    const t = tokens[i];
    if (t.type !== 'ident' || tokens[i + 1].value !== '(') continue;
    const low = t.value.toLowerCase();
    const valTok = tokens[i + 3] && tokens[i + 3].value === ',' ? tokens[i + 4] : null;
    if (low === 'define' && tokens[i + 2].type === 'string' && DEBUG_DEFINE_CONSTS.has(tokens[i + 2].value.toLowerCase())) {
      if (valTok && ((valTok.type === 'ident' && valTok.value.toLowerCase() === 'true') || (valTok.type === 'number' && valTok.value === '1'))) {
        pushAdv(t.line, 'wp-cert:debug-flag-enabled', `Shipped plugin enables debug constant ${tokens[i + 2].value}`, `Remove define('${tokens[i + 2].value}', true) before releasing.`);
      }
    } else if (low === 'error_reporting') {
      const arg = tokens[i + 2];
      if (!arg || !((arg.type === 'number' && arg.value === '0') || arg.value === ')')) {
        pushAdv(t.line, 'wp-cert:debug-flag-enabled', `Shipped plugin overrides PHP error_reporting() in "${fileRec.path}"`, 'Remove runtime error_reporting() overrides from shipped plugin code.');
      }
    } else if (low === 'ini_set' && tokens[i + 2].type === 'string' && tokens[i + 2].value.toLowerCase() === 'display_errors') {
      if (valTok && ((valTok.type === 'string' && /^(?:1|on|true)$/i.test(valTok.value)) || (valTok.type === 'number' && valTok.value === '1') || (valTok.type === 'ident' && valTok.value.toLowerCase() === 'true'))) {
        pushAdv(t.line, 'wp-cert:debug-flag-enabled', `Shipped plugin enables display_errors via ini_set() in "${fileRec.path}"`, "Remove ini_set('display_errors', ...) before releasing.");
      }
    }
  }
}

function signCertificationStatement(statement, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Unsupported signing key type "${privKey.asymmetricKeyType}"; expected ed25519`);
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyWordPressCertification(dsseEnvelope, publicKeyPem) {
  const fail = (reason) => ({ verified: false, ok: false, reason });
  if (!dsseEnvelope || typeof dsseEnvelope !== 'object' || Array.isArray(dsseEnvelope)) return fail('DSSE envelope must be an object');
  if (!publicKeyPem) return fail('Ed25519 public key PEM is required');
  if (dsseEnvelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported DSSE payloadType "${dsseEnvelope.payloadType}"`);
  const payloadBuf = decodeStrictBase64(dsseEnvelope.payload);
  if (!payloadBuf) return fail('DSSE payload is missing or not canonical base64');
  if (!Array.isArray(dsseEnvelope.signatures) || dsseEnvelope.signatures.length === 0) return fail('DSSE envelope missing signatures array');
  let pubKey; let expectedKeyId;
  try {
    pubKey = typeof publicKeyPem === 'object' && publicKeyPem.type === 'public' ? publicKeyPem : crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Public key must be ed25519, got "${pubKey.asymmetricKeyType}"`);
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const matching = dsseEnvelope.signatures.filter((s) => s && typeof s === 'object' && safeHexEqual(s.keyid, expectedKeyId));
  if (matching.length === 0) return fail(`No DSSE signature matches keyId "${expectedKeyId}"`);
  const pae = dssePae(dsseEnvelope.payloadType, payloadBuf);
  const sigOk = matching.some((entry) => {
    const sigBuf = decodeStrictBase64(entry.sig);
    if (!sigBuf || sigBuf.length !== 64) return false;
    try { return crypto.verify(null, pae, pubKey, sigBuf); } catch { return false; /* error-ok: fail closed */ }
  });
  if (!sigOk) return fail('Ed25519 DSSE cryptographic signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid DSSE JSON payload: ${err.message}`); }
  if (!statement || typeof statement !== 'object' || statement._type !== IN_TOTO_STATEMENT_TYPE) return fail('Invalid in-toto Statement v1 _type');
  if (statement.predicateType !== CERTIFICATION_PREDICATE_TYPE) return fail(`Unexpected predicateType "${statement.predicateType}"`);
  const verdict = statement.predicate && statement.predicate.verdict;
  if (!VALID_VERDICTS.has(verdict)) return fail(`Invalid certification verdict "${verdict}"`);
  return { verified: true, ok: true, keyId: expectedKeyId, verdict, predicateType: statement.predicateType, statement, reason: `Verified Ed25519 DSSE v1 WordPress certification (verdict=${verdict})` };
}

function buildRemediationMarkdown(result) {
  const fmtList = (items) => (items.length === 0 ? ['', 'None.']
    : items.flatMap((f) => ['', `- **${f.file}:${f.line}** [\`${f.ruleId}\`] — ${f.message}`, `  - **Fix:** ${f.remediation}`]));
  const ds = result.diffAudit && result.diffAudit.summary ? result.diffAudit.summary : {};
  const diffLine = !result.diffAudit ? 'Single-version certification (no `--prev-dir` supplied).'
    : `- **Diff Verdict:** \`${result.diffAudit.verdict}\` (compared: ${ds.filesCompared || 0}, modified: ${ds.modifiedFiles || 0}, blocked: ${ds.blockedFindings || 0}, review: ${ds.reviewFindings || 0})`;
  return [
    '# WordPress Release Security Certification Dossier', '',
    `- **Verdict:** \`${result.verdict}\``,
    `- **Plugin:** ${result.headers.pluginName || '(unnamed plugin)'}${result.headers.version ? ` v${result.headers.version}` : ''}`,
    `- **License:** ${result.headers.license || 'Missing'} (${result.licenseCheck.compatible ? 'GPL-compatible' : 'Needs review'})`,
    `- **SHA-256 Inventory Digest:** \`${result.inventoryDigest || 'N/A'}\``,
    `- **PHP Files Verified:** ${result.summary.phpFiles}`,
    `- **Signature:** ${result.dsse ? `Signed Ed25519 DSSE v1 (keyid \`${result.dsse.signatures[0].keyid}\`)` : 'Unsigned'}`,
    '', '## Blocking Security Findings', ...fmtList(result.blockingFindings),
    '', '## Hygiene & Advisory Warnings', ...fmtList(result.advisoryFindings),
    '', '## N-1 Release Diff Summary', '', diffLine,
    '', '## Not Checked / Refused Paths',
    ...(result.notChecked.length === 0 ? ['', 'None.'] : result.notChecked.map((nc) => `- \`${nc.path}\`: ${nc.reason}`)), '',
  ].join('\n');
}

function runOptionalDiffAudit(previousDir, pluginDir, opts, notChecked, blockingFindings, advisoryFindings) {
  let prevLstat = null;
  try { prevLstat = fs.lstatSync(previousDir); } catch (err) { notChecked.push({ path: String(previousDir), reason: `prevDir:${errCode(err, 'unreadable')}` }); }
  if (prevLstat && prevLstat.isSymbolicLink()) { notChecked.push({ path: String(previousDir), reason: 'prevDir:symlink-rejected' }); return { verdict: 'NOT_CHECKED', reason: 'prevDir:symlink-rejected', summary: {}, findings: [] }; }
  if (!prevLstat || !prevLstat.isDirectory()) return { verdict: 'NOT_CHECKED', reason: 'prevDir:unreadable', summary: {}, findings: [] };
  const diffAudit = auditWordPressPluginDiff(previousDir, pluginDir, opts);
  for (const sk of (diffAudit.inventory && diffAudit.inventory.skipped) || []) {
    if (!notChecked.some((n) => n.path === sk.path && n.reason === sk.reason)) notChecked.push({ path: sk.path, reason: sk.reason });
  }
  for (const df of diffAudit.findings || []) {
    const entry = { file: df.file, line: df.line || 1, ruleId: df.rule, severity: df.severity || 'error', blocking: df.risk === 'BLOCKED', source: 'n-1-diff', message: df.message, remediation: df.suggestion || 'Remediate the N-1 release regression before shipping.' };
    if (entry.blocking) blockingFindings.push(entry); else advisoryFindings.push(entry);
  }
  return diffAudit;
}

function certifyWordPressPlugin(pluginDir, opts = {}) {
  const collected = collectPluginFiles(pluginDir, opts);
  const notChecked = [...collected.notChecked]; const blockingFindings = []; const advisoryFindings = [];
  if (!collected.ok || collected.phpFiles.length === 0) {
    const reason = collected.ok ? 'no-php-files-found' : collected.reason;
    if (collected.ok) notChecked.push({ path: '.', reason });
    const base = {
      verdict: 'NOT CHECKED', reason, pluginDir: String(pluginDir || ''),
      headers: { mainFile: null, pluginName: null, version: null, requiresPhp: null, license: null },
      licenseCheck: { compatible: false, normalized: null, reason: 'Not checked' },
      inventoryDigest: null, inventory: [], blockingFindings, advisoryFindings, findings: [], notChecked, diffAudit: null, dsse: null,
      summary: { phpFiles: 0, manifestFiles: collected.manifestFiles.length, blocking: 0, advisory: 0, notChecked: notChecked.length },
    };
    base.remediationMarkdown = buildRemediationMarkdown(base);
    return base;
  }

  const allInspected = [...collected.phpFiles, ...collected.manifestFiles].sort((a, b) => a.path.localeCompare(b.path));
  const inventory = allInspected.map((f) => ({ path: f.path, sha256: f.sha256, bytes: f.bytes }));
  const inventoryDigest = sha256(inventory.map((f) => `${f.path}\0${f.sha256}`).join('\n'));
  const headers = parsePluginHeaders(collected.phpFiles, collected.manifestFiles);
  const licenseCheck = checkLicenseCompatibility(headers.license);
  const headerFile = headers.mainFile || collected.phpFiles[0].path;
  for (const [failed, ruleId, message, remediation] of [
    [!headers.pluginName, 'wp-cert:missing-plugin-name', 'Missing "Plugin Name:" header in main plugin PHP file', 'Add a WordPress plugin header block with "Plugin Name:".'],
    [!headers.version, 'wp-cert:missing-plugin-version', 'Missing "Version:" header in main plugin PHP file', 'Declare a semantic "Version:" header in the main plugin file.'],
    [!headers.requiresPhp, 'wp-cert:missing-requires-php', 'Missing "Requires PHP:" header in main plugin PHP file', 'Declare a supported "Requires PHP:" version in the plugin header.'],
    [!headers.license || !licenseCheck.compatible, 'wp-cert:license-gpl-compatibility', licenseCheck.reason, 'Declare a GPL-compatible license such as "License: GPL-2.0-or-later".'],
  ]) {
    if (failed) advisoryFindings.push({ file: headerFile, line: 1, ruleId, severity: 'warning', blocking: false, message, remediation });
  }

  const shipScope = createShipScope({
    distignore: readRootText(collected.realRoot, '.distignore'),
    gitattributes: readRootText(collected.realRoot, '.gitattributes'),
  });
  const authCtx = collectPluginAuthContext(collected.phpFiles.map((f) => f.content));
  for (const fileRec of collected.phpFiles) {
    for (const f of analyzePhpWordPress(fileRec.content, fileRec.path, { ...authCtx, notShipped: shipScope.isNotShipped(fileRec.path) }).findings) {
      // An AST hit blocks only with measured ledger standing; otherwise it is advisory (Doctrine 16).
      const blocks = hasBlockingStanding(f.rule, 'wp-release-certifier', { ledger: opts.ledger });
      (blocks ? blockingFindings : advisoryFindings).push({ file: fileRec.path, line: f.line || 1, ruleId: f.rule, severity: blocks ? (f.severity || 'error') : 'warning', blocking: blocks, source: 'php-ast', message: f.message, remediation: f.suggestion || 'Sanitize, escape, or authorize this operation before release.' });
    }
    analyzePhpHygiene(fileRec, advisoryFindings, shipScope);
  }

  const diffAudit = opts.previousDir ? runOptionalDiffAudit(opts.previousDir, pluginDir, { maxFiles: WP_CERT_MAX_FILES, ...opts }, notChecked, blockingFindings, advisoryFindings) : null;
  const verdict = blockingFindings.length > 0 ? 'BLOCKED' : (advisoryFindings.length > 0 || notChecked.length > 0 ? 'ADVISORY' : 'PASSED');
  const pluginName = headers.pluginName || path.basename(collected.realRoot);
  const dsse = opts.privateKeyPem ? signCertificationStatement({
    _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: pluginName, digest: { sha256: inventoryDigest } }], predicateType: CERTIFICATION_PREDICATE_TYPE,
    predicate: {
      verdict, issuedAt: opts.issuedAt || new Date().toISOString(),
      plugin: { name: pluginName, version: headers.version, requiresPhp: headers.requiresPhp, license: headers.license, gplCompatible: licenseCheck.compatible },
      inventoryDigest, filesInspected: inventory.length, phpFilesInspected: collected.phpFiles.length,
      summary: { blocking: blockingFindings.length, advisory: advisoryFindings.length, notChecked: notChecked.length }, diffVerdict: diffAudit ? diffAudit.verdict : null,
    },
  }, opts.privateKeyPem) : null;

  const coverage = {
    phpFilesRead: collected.phpFiles.length,
    filesNotRead: collected.stats ? collected.stats.notRead : 0,
    truncated: Boolean(collected.stats && collected.stats.truncated),
    complete: !(collected.stats && collected.stats.truncated) && notChecked.length === 0,
  };
  const result = {
    verdict, pluginDir: collected.realRoot, headers, licenseCheck, inventoryDigest, inventory, coverage,
    blockingFindings, advisoryFindings, findings: [...blockingFindings, ...advisoryFindings], notChecked, diffAudit, dsse,
    summary: { phpFiles: collected.phpFiles.length, manifestFiles: collected.manifestFiles.length, blocking: blockingFindings.length, advisory: advisoryFindings.length, notChecked: notChecked.length },
  };
  result.remediationMarkdown = buildRemediationMarkdown(result);
  return result;
}

function writeAtomicNoFollow(realOutDir, fileName, content) {
  const target = path.join(realOutDir, fileName);
  if (!isContainedInRoot(realOutDir, target)) { const e = new Error(`Refusing artifact path outside output directory: ${fileName}`); e.code = 'EACCES'; throw e; }
  assertNotSymlink(target, fileName);
  const tmp = path.join(realOutDir, `.${fileName}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  let fd = null;
  try {
    fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
    fs.writeSync(fd, Buffer.from(content, 'utf8')); fs.fsyncSync(fd); fs.closeSync(fd); fd = null;
    assertNotSymlink(target, fileName);
    fs.renameSync(tmp, target);
    return target;
  } catch (err) {
    if (fd !== null) { try { fs.closeSync(fd); } catch { /* error-ok: fd close cleanup */ } }
    try { fs.rmSync(tmp, { force: true }); } catch { /* error-ok: temp file cleanup */ }
    throw err;
  }
}

function writeCertificationArtifacts(result, outDir) {
  if (!result || typeof result !== 'object') throw new TypeError('certification result must be an object');
  if (typeof outDir !== 'string' || !outDir.trim()) throw new TypeError('outDir must be a non-empty string');
  const resolved = path.resolve(outDir);
  assertNotSymlink(resolved, path.basename(resolved));
  fs.mkdirSync(resolved, { recursive: true });
  const realOut = fs.realpathSync(resolved);
  return {
    outDir: realOut,
    certificationJson: writeAtomicNoFollow(realOut, 'certification.json', `${JSON.stringify(result, null, 2)}\n`),
    remediationDossier: writeAtomicNoFollow(realOut, 'remediation-dossier.md', result.remediationMarkdown || ''),
    dsseJson: result.dsse ? writeAtomicNoFollow(realOut, 'certification.dsse.json', `${JSON.stringify(result.dsse, null, 2)}\n`) : null,
  };
}

module.exports = { CERTIFICATION_PREDICATE_TYPE, checkLicenseCompatibility, certifyWordPressPlugin, verifyWordPressCertification, writeCertificationArtifacts };
