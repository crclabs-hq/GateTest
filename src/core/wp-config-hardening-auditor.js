'use strict';
/**
 * Offline WordPress `wp-config.php` & `.htaccess` Enterprise Hardening Auditor.
 * Zero-egress, O_NOFOLLOW bounded reads, PHP lexer/AST parsing, four-state honesty,
 * SARIF 2.1.0, Markdown reporting, and Ed25519 DSSE v1 + in-toto Statement v1 signing.
 */
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { isExcludedDirAt } = require('./walk-excludes');
const { tokenizePhp } = require('./ast-php-lexer');
const { findMatchingDelim, splitTopLevelArgs } = require('./ast-php-taint');
const { canonicalJson } = require('./report-provenance');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');

const PREDICATE_TYPE = 'https://gatetest.io/attestation/wp-config-hardening/v1';
const SARIF_SCHEMA = 'https://json.schemastore.org/sarif-2.1.0.json';
const PKG_VERSION = require('../../package.json').version;
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0;
const MAX_FILE_BYTES = 512 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;

const SALT_CONSTANTS = new Set(['AUTH_KEY', 'SECURE_AUTH_KEY', 'LOGGED_IN_KEY', 'NONCE_KEY', 'AUTH_SALT', 'SECURE_AUTH_SALT', 'LOGGED_IN_SALT', 'NONCE_SALT']);
const DEBUG_CONSTANTS = new Set(['WP_DEBUG', 'WP_DEBUG_DISPLAY', 'SCRIPT_DEBUG']);
const FILE_LOCK_CONSTANTS = new Set(['DISALLOW_FILE_EDIT', 'DISALLOW_FILE_MODS']);
const WEAK_DB_PASSWORDS = new Set(['', 'root', 'password', 'admin', 'wordpress']);
const LOCALHOST_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]']);

const RULES = Object.freeze({
  'security:wp-debug-or-file-edit-enabled': { cwe: 'CWE-489', summary: 'WordPress debug mode enabled or dashboard file editing not locked down', remediation: 'Set WP_DEBUG/WP_DEBUG_DISPLAY/SCRIPT_DEBUG to false and DISALLOW_FILE_EDIT to true.' },
  'security:wp-weak-salts-or-db-cred': { cwe: 'CWE-798', summary: 'Weak WordPress salts, hardcoded weak DB_PASSWORD, or default table prefix', remediation: 'Use 64+ char unique salts, load DB_PASSWORD from environment/secrets, and avoid wp_ prefix.' },
  'tls-security:wp-force-ssl-admin-disabled': { cwe: 'CWE-319', summary: 'WordPress admin TLS enforcement disabled or plaintext HTTP site URL configured', remediation: 'Set FORCE_SSL_ADMIN to true and configure WP_HOME and WP_SITEURL with https://.' },
  'security:wp-htaccess-unsafe-exposure': { cwe: 'CWE-538', summary: 'Unsafe .htaccess indexing, PHP execution in uploads, or missing sensitive file deny rules', remediation: 'Set Options -Indexes, block .php in uploads/.htaccess, and deny wp-config.php and xmlrpc.php.' },
});

const sha256 = (data) => crypto.createHash('sha256').update(data).digest('hex');
const toPosix = (p) => String(p || '').replace(/\\/g, '/');
const isWpConfigName = (name) => /^wp-config(?:-[A-Za-z0-9._-]+)?\.php$/i.test(name);
const isUploadsHtaccess = (rel) => rel === 'uploads/.htaccess' || rel.endsWith('/uploads/.htaccess');
const safeEqual = (a, b) => typeof a === 'string' && typeof b === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function decodeStrictBase64(b64) {
  if (typeof b64 !== 'string' || !b64.length || b64.length % 4 !== 0 || !STRICT_B64_RE.test(b64)) return null;
  const buf = Buffer.from(b64, 'base64');
  return buf.toString('base64') === b64 ? buf : null;
}

function readRegularFileNoFollow(filePath, maxBytes = MAX_FILE_BYTES) {
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const code = (err && err.code) || 'ERR_OPEN';
    return { ok: false, code, reason: (code === 'ELOOP' || code === 'EMLINK') ? 'symlink refused by O_NOFOLLOW' : `open failed (${code})` };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'EINVAL', reason: 'not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'EFBIG', reason: `exceeds ${maxBytes}-byte ceiling` };
    return { ok: true, text: fs.readFileSync(fd, 'utf8'), size: st.size };
  } finally { fs.closeSync(fd); }
}

function writeTextAtomicNoFollow(destPath, content) {
  const resolved = path.resolve(String(destPath));
  let checkFd;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) throw Object.assign(new Error(`Non-regular output path: ${resolved}`), { code: 'EINVAL' });
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) throw Object.assign(new Error(`Symlink output refused: ${resolved}`), { code: 'ELOOP' });
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) fs.closeSync(checkFd); }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(parent), `.gt-wp-hardening-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(String(content), 'utf8')); fs.fsyncSync(fd); }
  catch (err) { fs.closeSync(fd); try { fs.unlinkSync(tmp); } catch { /* error-ok: temp file cleanup */ } throw err; }
  fs.closeSync(fd);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function collectTargets(targetPath) {
  const resolved = path.resolve(String(targetPath || '.'));
  const files = [];
  const notChecked = [];
  let st;
  try { st = fs.lstatSync(resolved); } catch (err) {
    throw Object.assign(new Error(`Target path unreadable: ${err.message}`), { code: err.code || 'ENOENT' });
  }
  if (st.isSymbolicLink()) { notChecked.push({ file: path.basename(resolved), reason: 'symlink refused by O_NOFOLLOW' }); return { root: path.dirname(resolved), files, notChecked }; }
  if (st.isFile()) {
    const base = path.basename(resolved);
    if (isWpConfigName(base)) files.push({ full: resolved, rel: base, kind: 'wp-config' });
    else if (base === '.htaccess') files.push({ full: resolved, rel: base, kind: 'htaccess' });
    return { root: path.dirname(resolved), files, notChecked };
  }
  if (!st.isDirectory()) throw Object.assign(new Error(`Target is not a file or directory: ${resolved}`), { code: 'EINVAL' });
  const walk = (dir, ancestors) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(resolved, full));
      if (entry.isSymbolicLink()) {
        if (isWpConfigName(entry.name) || entry.name === '.htaccess') notChecked.push({ file: rel, reason: 'symlink refused by O_NOFOLLOW' });
        continue;
      }
      if (entry.isDirectory()) { if (!isExcludedDirAt(ancestors, entry.name)) walk(full, [...ancestors, entry.name]); continue; }
      if (!entry.isFile()) continue;
      if (isWpConfigName(entry.name) && entry.name.toLowerCase() !== 'wp-config-sample.php') files.push({ full, rel, kind: 'wp-config' });
      else if (entry.name === '.htaccess' && (rel === '.htaccess' || isUploadsHtaccess(rel))) files.push({ full, rel, kind: 'htaccess' });
    }
  };
  walk(resolved, []);
  return { root: resolved, files, notChecked };
}

function makeFinding(rule, standing, file, line, message) {
  const meta = RULES[rule];
  return { rule, severity: standing === 'blocking' ? 'error' : 'warning', standing, cwe: meta.cwe, file, line, message, remediation: meta.remediation };
}

function parseBoolArg(valTokens) {
  if (!valTokens || valTokens.length !== 1) return null;
  const tok = valTokens[0];
  const norm = String(tok.value || '').trim().toLowerCase();
  if (tok.type === 'ident' || tok.type === 'number' || tok.type === 'string') {
    if (norm === 'true' || norm === '1') return true;
    if (norm === 'false' || norm === '0' || (tok.type === 'string' && norm === '')) return false;
  }
  return null;
}

function parseLiteralStringArg(valTokens) {
  if (!valTokens || valTokens.length !== 1) return null;
  const tok = valTokens[0];
  if (tok.type !== 'string' || (Array.isArray(tok.interpolatedVars) && tok.interpolatedVars.length > 0)) return null;
  return tok.value;
}

function isPlaintextNonLocalHttp(urlText) {
  const trimmed = String(urlText || '').trim();
  if (!/^http:\/\//i.test(trimmed)) return false;
  let host = '';
  try { host = new URL(trimmed).hostname.toLowerCase(); }
  catch { /* error-ok: fallback host extraction */ const m = /^http:\/\/([^/:?#\s]+)/i.exec(trimmed); host = m ? m[1].toLowerCase() : ''; }
  return !LOCALHOST_HOSTS.has(host) && !host.endsWith('.localhost');
}

function auditWpConfig(rel, text) {
  const findings = [];
  const tokens = tokenizePhp(text);
  const defined = new Set();
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i];
    if (tok.type === 'var' && tok.value === '$table_prefix' && tokens[i + 1] && tokens[i + 1].value === '=' && tokens[i + 2] && tokens[i + 2].type === 'string') {
      if (tokens[i + 2].value.trim().toLowerCase() === 'wp_') {
        findings.push(makeFinding('security:wp-weak-salts-or-db-cred', 'advisory', rel, tok.line, 'Default $table_prefix ("wp_") is configured; use a unique table prefix.'));
      }
      continue;
    }
    if (tok.type !== 'ident' || tok.value.toLowerCase() !== 'define' || !tokens[i + 1] || tokens[i + 1].value !== '(') continue;
    const close = findMatchingDelim(tokens, i + 1, '(', ')');
    const args = splitTopLevelArgs(tokens, i + 2, close);
    if (args.length < 2) continue;
    const nameRaw = parseLiteralStringArg(args[0]);
    if (!nameRaw) continue;
    const name = nameRaw.toUpperCase();
    const valTokens = args[1];
    const line = tok.line;
    defined.add(name);
    const boolVal = parseBoolArg(valTokens);
    const strVal = parseLiteralStringArg(valTokens);
    if (DEBUG_CONSTANTS.has(name) && boolVal === true) findings.push(makeFinding('security:wp-debug-or-file-edit-enabled', 'blocking', rel, line, `${name} is enabled (true); disable debug flags in production.`));
    if (FILE_LOCK_CONSTANTS.has(name) && boolVal === false) findings.push(makeFinding('security:wp-debug-or-file-edit-enabled', 'blocking', rel, line, `${name} is explicitly false; lock down dashboard file editing.`));
    if (SALT_CONSTANTS.has(name) && strVal !== null) {
      if (/put your unique phrase here/i.test(strVal)) findings.push(makeFinding('security:wp-weak-salts-or-db-cred', 'blocking', rel, line, `${name} uses the default placeholder salt phrase.`));
      else if (strVal.trim().length < 32) findings.push(makeFinding('security:wp-weak-salts-or-db-cred', 'blocking', rel, line, `${name} is shorter than 32 characters; configure a 64+ character salt.`));
    }
    if (name === 'DB_PASSWORD' && strVal !== null && WEAK_DB_PASSWORDS.has(strVal.trim().toLowerCase())) {
      findings.push(makeFinding('security:wp-weak-salts-or-db-cred', 'blocking', rel, line, 'DB_PASSWORD uses a hardcoded weak or empty credential; load from environment or secret manager.'));
    }
    if (name === 'FORCE_SSL_ADMIN' && boolVal === false) findings.push(makeFinding('tls-security:wp-force-ssl-admin-disabled', 'blocking', rel, line, 'FORCE_SSL_ADMIN is disabled (false); enforce HTTPS for admin sessions.'));
    if ((name === 'WP_HOME' || name === 'WP_SITEURL') && strVal !== null && isPlaintextNonLocalHttp(strVal)) {
      findings.push(makeFinding('tls-security:wp-force-ssl-admin-disabled', 'blocking', rel, line, `${name} uses plaintext http:// for a non-localhost origin; enforce https://.`));
    }
  }
  if (path.basename(rel).toLowerCase() === 'wp-config.php' && !defined.has('DISALLOW_FILE_EDIT')) {
    findings.push(makeFinding('security:wp-debug-or-file-edit-enabled', 'advisory', rel, 1, 'DISALLOW_FILE_EDIT is omitted in wp-config.php; define it as true.'));
  }
  return findings;
}

function hasFileDenyRule(activeText, activeLines, filePatternRe) {
  const blockRe = /<Files(?:Match)?\s+([^>]+)>([\s\S]*?)<\/Files(?:Match)?>/gi;
  let m;
  while ((m = blockRe.exec(activeText)) !== null) {
    if (filePatternRe.test(m[1]) && /\b(?:deny\s+from\s+all|require\s+all\s+denied)\b/i.test(m[2])) return true;
  }
  return activeLines.some((l) => /^\s*RewriteRule\s+/i.test(l) && filePatternRe.test(l) && /\[[^\]]*\bF\b/i.test(l));
}

function auditHtaccess(rel, text) {
  const findings = [];
  const rawLines = text.split(/\r?\n/);
  const activeLines = [];
  for (let i = 0; i < rawLines.length; i += 1) {
    const trimmed = rawLines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    activeLines.push(rawLines[i]);
    if (/^\s*Options\s+/i.test(rawLines[i]) && /(?:^|\s)\+?Indexes(?:\s|$)/i.test(rawLines[i].replace(/^\s*Options\s+/i, ' '))) {
      findings.push(makeFinding('security:wp-htaccess-unsafe-exposure', 'blocking', rel, i + 1, 'Directory listing is enabled via Options Indexes; use Options -Indexes.'));
    }
  }
  const activeText = activeLines.join('\n');
  if (isUploadsHtaccess(rel)) {
    const blocksPhp = hasFileDenyRule(activeText, activeLines, /\.?php/i) || /\bphp(?:_admin)?_flag\s+engine\s+off\b/i.test(activeText) || /\b(?:RemoveHandler|RemoveType)\s+[^\n]*\.php\b/i.test(activeText);
    if (!blocksPhp) findings.push(makeFinding('security:wp-htaccess-unsafe-exposure', 'blocking', rel, 1, 'uploads/.htaccess does not block .php execution; deny PHP files inside uploads.'));
    return findings;
  }
  const missing = [];
  if (!hasFileDenyRule(activeText, activeLines, /wp-config(?:\\\.|\.)?php/i)) missing.push('wp-config.php');
  if (!hasFileDenyRule(activeText, activeLines, /xmlrpc(?:\\\.|\.)?php/i)) missing.push('xmlrpc.php');
  if (missing.length > 0) findings.push(makeFinding('security:wp-htaccess-unsafe-exposure', 'advisory', rel, 1, `Root .htaccess omits direct access deny rules for ${missing.join(' and ')}.`));
  return findings;
}

function auditWordPressHardening(targetPath, opts = {}) {
  const { root, files, notChecked } = collectTargets(targetPath);
  const findings = [];
  let filesAudited = 0;
  let wpConfigFiles = 0;
  let htaccessFiles = 0;
  for (const entry of files) {
    const read = readRegularFileNoFollow(entry.full, opts.maxFileBytes || MAX_FILE_BYTES);
    if (!read.ok) { notChecked.push({ file: entry.rel, reason: read.reason }); continue; }
    filesAudited += 1;
    if (entry.kind === 'wp-config') { wpConfigFiles += 1; findings.push(...auditWpConfig(entry.rel, read.text)); }
    else { htaccessFiles += 1; findings.push(...auditHtaccess(entry.rel, read.text)); }
  }
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.rule.localeCompare(b.rule));
  const blocking = findings.filter((f) => f.standing === 'blocking').length;
  const advisory = findings.filter((f) => f.standing === 'advisory').length;
  const status = filesAudited === 0 ? 'NOT CHECKED' : (blocking > 0 ? 'BLOCKED' : (advisory > 0 ? 'ADVISORY' : (notChecked.length > 0 ? 'NOT CHECKED' : 'PASSED')));
  const summary = { filesAudited, wpConfigFiles, htaccessFiles, blocking, advisory };
  const digest = sha256(canonicalJson({ status, summary, findings, notChecked }));
  return { tool: 'gatetest-wp-config-hardening-auditor', status, target: path.resolve(String(targetPath || '.')), root, auditedAt: opts.auditedAt || new Date().toISOString(), summary, findings, notChecked, digest };
}

function formatMarkdown(report) {
  const s = report.summary;
  const lines = [
    `# WordPress Hardening Audit — ${report.status}`, '',
    `- **Files audited:** ${s.filesAudited} (wp-config: ${s.wpConfigFiles}, .htaccess: ${s.htaccessFiles})`,
    `- **Blocking:** ${s.blocking} | **Advisory:** ${s.advisory} | **Not checked:** ${(report.notChecked || []).length}`,
    `- **Digest (SHA-256):** \`${report.digest}\``, '',
  ];
  if (!report.findings.length) lines.push(report.status === 'NOT CHECKED' ? 'No WordPress configuration files were audited.' : 'No hardening issues detected.');
  else {
    lines.push('| Standing | Rule | Location | Detail |', '| --- | --- | --- | --- |');
    for (const f of report.findings) lines.push(`| ${f.standing.toUpperCase()} | \`${f.rule}\` | \`${f.file}:${f.line}\` | ${f.message} |`);
  }
  return `${lines.join('\n')}\n`;
}

function formatSarif(report) {
  const ruleIds = [...new Set(report.findings.map((f) => f.rule))].sort();
  return {
    $schema: SARIF_SCHEMA,
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'GateTest WordPress Hardening Auditor', version: PKG_VERSION, informationUri: 'https://gatetest.io', rules: ruleIds.map((id) => ({ id, shortDescription: { text: (RULES[id] && RULES[id].summary) || id }, help: { text: (RULES[id] && RULES[id].remediation) || '' } })) } },
      results: report.findings.map((f) => ({ ruleId: f.rule, level: f.standing === 'blocking' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: f.line } } }], properties: { standing: f.standing, cwe: f.cwe } })),
      properties: { status: report.status, summary: report.summary, digest: report.digest },
    }],
  };
}

function signDsse(report, privateKeyPem) {
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const statement = { _type: IN_TOTO_STATEMENT_TYPE, subject: [{ name: path.basename(report.target || 'wordpress-target'), digest: { sha256: report.digest } }], predicateType: PREDICATE_TYPE, predicate: { status: report.status, auditedAt: report.auditedAt, summary: report.summary, findings: report.findings, notChecked: report.notChecked } };
  const payloadBuf = Buffer.from(canonicalJson(statement), 'utf8');
  const keyid = keyIdForPublicKey(crypto.createPublicKey(privKey));
  const sig = crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid, sig }] };
}

function verifyDsse(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || envelope.payloadType !== DSSE_PAYLOAD_TYPE) return { ok: false, verified: false, reason: 'Invalid DSSE envelope or unsupported payloadType' };
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return { ok: false, verified: false, reason: 'Missing or malformed DSSE payload/signatures' };
  let pubKey;
  let expectedKeyId;
  try {
    pubKey = crypto.createPublicKey(publicKeyPem);
    if (pubKey.asymmetricKeyType !== 'ed25519') return { ok: false, verified: false, reason: 'Trusted key must be ed25519' };
    expectedKeyId = keyIdForPublicKey(pubKey);
  } catch (err) { return { ok: false, verified: false, reason: `Invalid public key: ${err.message}` }; }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.some((e) => e && safeEqual(e.keyid, expectedKeyId) && (() => { const sb = decodeStrictBase64(e.sig); return Boolean(sb && sb.length === 64 && crypto.verify(null, pae, pubKey, sb)); })());
  if (!matched) return { ok: false, verified: false, reason: 'Ed25519 signature verification failed' };
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return { ok: false, verified: false, reason: `Invalid statement JSON: ${err.message}` }; }
  if (statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== PREDICATE_TYPE) return { ok: false, verified: false, reason: 'Unexpected in-toto statement or predicateType' };
  return { ok: true, verified: true, keyid: expectedKeyId, status: statement.predicate.status, statement };
}

module.exports = { PREDICATE_TYPE, RULES, auditWordPressHardening, formatMarkdown, formatSarif, signDsse, verifyDsse, readRegularFileNoFollow, writeTextAtomicNoFollow };
