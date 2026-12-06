'use strict';

/**
 * Sovereign Linux Systemd Service Unit & Crontab Hardening Auditor.
 * Zero-dependency offline auditor for *.service units and crontab / cron.d/* files:
 * SHA-256 digests, four-state honesty, SARIF 2.1.0 + Markdown, Ed25519 DSSE v1.
 */

const crypto = require('node:crypto'), fs = require('node:fs'), path = require('node:path');
const { DSSE_PAYLOAD_TYPE, IN_TOTO_STATEMENT_TYPE, dssePae, keyIdForPublicKey } = require('./merge-attestation');
const { canonicalJson } = require('./report-provenance');
const { isExcludedDirAt, isAuditNonProdDir } = require('./walk-excludes');

const HOST_HARDENING_PREDICATE_TYPE = 'https://gatetest.io/schemas/systemd-cron-audit/v1';
const O_NOFOLLOW = fs.constants.O_NOFOLLOW || 0, MAX_UNIT_BYTES = 1024 * 1024;
const STRICT_B64_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const CURL_PIPE_SH_RE = /\bcurl\b[^|\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/(?:env\s+)?)?(?:ba|z|da|a|k)?sh\b/i;
const WGET_PIPE_SH_RE = /\bwget\b[^|\n]*(?:-O\s*-|--output-document(?:=|\s+)-|-[a-zA-Z]*O\s*-)[^|\n]*\|\s*(?:sudo\s+)?(?:\/(?:usr\/)?bin\/(?:env\s+)?)?(?:ba|z|da|a|k)?sh\b/i;
const TMP_PATH_RE = /^['"]?\/(?:var\/)?tmp\/\S+/;
const INTERPRETERS = new Set(['sh', 'bash', 'dash', 'zsh', 'ash', 'ksh', 'python', 'python2', 'python3', 'perl', 'ruby', 'node']);
const KNOWN_CMDS = new Set(['flock', 'timeout', 'curl', 'wget', 'sh', 'bash', 'dash', 'zsh', 'env', 'sudo', 'nice', 'ionice', 'python', 'python3', 'node', 'perl', 'ruby', 'php', 'echo', 'find', 'tar', 'rsync', 'systemctl', 'docker']);
const CRON_SPECIAL_RE = /^@(?:reboot|yearly|annually|monthly|weekly|daily|midnight|hourly)\s+(.+)$/i;
const CRON_FIVE_RE = /^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.+)$/;
const HIGH_FREQ_MIN_RE = /^(?:\*|(?:0-59|\*)\/[1-5])$/;
const NON_CRON_EXT_RE = /\.(?:md|txt|json|ya?ml|bak|orig|dpkg-[a-z]+|rpmnew|rpmsave)$/i;
const USER_UNIT_TARGET_RE = /^(?:default|graphical-session|sway-session|hyprland-session|plasma-workspace|gnome-session|pipewire)\.target$/i;
const USER_UNIT_PATH_RE = /(?:^|\/)systemd\/user\//i;

const defRule = (id, name, severity, title, remediation) => Object.freeze({ id, name, severity, title, remediation });
const RULES = Object.freeze({
  'systemd:service-runs-as-root-without-sandbox': defRule('systemd:service-runs-as-root-without-sandbox', 'SystemdRootWithoutSandbox', 'BLOCKED', 'Systemd service runs as root without sandboxing directives', 'Set a dedicated non-root User= and add NoNewPrivileges=true and ProtectSystem=strict.'),
  'systemd:unsafe-exec-start-command': defRule('systemd:unsafe-exec-start-command', 'SystemdUnsafeExecStart', 'BLOCKED', 'ExecStart/ExecStartPre executes from /tmp or pipes curl/wget into a shell', 'Install verified binaries under /usr/local/bin or /opt and verify SHA-256 digests offline.'),
  'cron:unsafe-remote-or-tmp-command': defRule('cron:unsafe-remote-or-tmp-command', 'CronUnsafeRemoteOrTmp', 'BLOCKED', 'Crontab entry executes from /tmp or pipes curl/wget into a shell', 'Run signed, immutable scripts from root-owned paths instead of /tmp or remote pipes.'),
  'cron:high-frequency-missing-lock': defRule('cron:high-frequency-missing-lock', 'CronHighFrequencyMissingLock', 'ADVISORY', 'High-frequency cron job lacks flock or timeout overlap protection', 'Wrap high-frequency cron jobs with flock -n /var/lock/<job>.lock and/or timeout.'),
  'systemd:missing-oom-or-restart-guard': defRule('systemd:missing-oom-or-restart-guard', 'SystemdMissingResilienceGuard', 'ADVISORY', 'Non-oneshot systemd service omits MemoryMax= or Restart= resilience guard', 'Add MemoryMax= (OOM containment) and Restart=on-failure to long-running services.'),
});

const sha256Hex = (data) => crypto.createHash('sha256').update(data).digest('hex');
const makeFinding = (ruleId, file, line, message) => ({ ruleId, severity: RULES[ruleId].severity, file, line, message, remediation: RULES[ruleId].remediation });
const fail = (reason, status = 'invalid') => ({ ok: false, status, reason });
const isTruth = (v) => v === 'true' || v === 'yes' || v === '1' || v === 'on';
const decodeStrictBase64 = (b64) => (typeof b64 === 'string' && b64 && b64.length % 4 === 0 && STRICT_B64_RE.test(b64) ? (() => { const b = Buffer.from(b64, 'base64'); return b.toString('base64') === b64 ? b : null; })() : null);

function readTextSafe(filePath, opts = {}) {
  const maxBytes = opts.maxBytes || MAX_UNIT_BYTES;
  let fd;
  try { fd = fs.openSync(filePath, fs.constants.O_RDONLY | O_NOFOLLOW); } catch (err) {
    const sym = err && (err.code === 'ELOOP' || err.code === 'EMLINK');
    return { ok: false, code: sym ? 'SYMLINK_REJECTED' : (err && err.code) || 'READ_ERROR', reason: sym ? 'Symlink rejected (O_NOFOLLOW)' : (err && err.message) || 'Unreadable file' };
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { ok: false, code: 'NOT_A_FILE', reason: 'Target path is not a regular file' };
    if (st.size > maxBytes) return { ok: false, code: 'FILE_TOO_LARGE', reason: `File exceeds ${maxBytes} byte limit` };
    if (opts.rootReal) {
      const real = fs.realpathSync(filePath);
      if (real !== opts.rootReal && !real.startsWith(`${opts.rootReal}${path.sep}`)) return { ok: false, code: 'PATH_ESCAPE', reason: 'Resolved path escapes target root' };
    }
    const buf = fs.readFileSync(fd);
    return { ok: true, content: buf.toString('utf8'), bytes: buf.length, sha256: sha256Hex(buf) };
  } catch (err) { return { ok: false, code: (err && err.code) || 'READ_ERROR', reason: (err && err.message) || 'Unreadable file' }; }
  finally { try { fs.closeSync(fd); } catch { /* error-ok: best-effort fd cleanup */ } }
}

function writeTextAtomicNoFollow(targetPath, text) {
  const resolved = path.resolve(String(targetPath));
  let checkFd;
  try {
    checkFd = fs.openSync(resolved, fs.constants.O_RDONLY | O_NOFOLLOW);
    if (!fs.fstatSync(checkFd).isFile()) { const e = new Error(`Refusing non-regular output path: ${resolved}`); e.code = 'EINVAL'; throw e; }
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) { const e = new Error(`Symlink rejected (O_NOFOLLOW): ${resolved}`); e.code = 'ELOOP'; throw e; }
    if (!err || err.code !== 'ENOENT') throw err;
  } finally { if (checkFd !== undefined) try { fs.closeSync(checkFd); } catch { /* error-ok: fd cleanup */ } }
  const parent = path.dirname(resolved);
  fs.mkdirSync(parent, { recursive: true, mode: 0o755 });
  const tmp = path.join(fs.realpathSync(parent), `.gt-host-audit-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  const fd = fs.openSync(tmp, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | O_NOFOLLOW, 0o600);
  try { fs.writeFileSync(fd, Buffer.from(String(text), 'utf8')); fs.fsyncSync(fd); }
  catch (err) { try { fs.closeSync(fd); } catch { /* error-ok: fd cleanup */ } try { fs.unlinkSync(tmp); } catch { /* error-ok: tmp cleanup */ } throw err; }
  fs.closeSync(fd);
  fs.renameSync(tmp, resolved);
  return resolved;
}

function unwrapCommandTokens(segment) {
  const parts = String(segment || '').trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < parts.length) {
    const base = path.posix.basename(parts[i].replace(/^['"]|['"]$/g, ''));
    if (base === 'sudo' || base === 'env' || base === 'nice' || base === 'ionice') {
      for (i += 1; i < parts.length && (parts[i].startsWith('-') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(parts[i]));) i += ((parts[i] === '-u' || parts[i] === '-n' || parts[i] === '-c') && i + 1 < parts.length) ? 2 : 1;
    } else if (base === 'flock' || base === 'timeout') {
      for (i += 1; i < parts.length && parts[i].startsWith('-');) i += ((parts[i] === '-w' || parts[i] === '-k' || parts[i] === '-s') && i + 1 < parts.length) ? 2 : 1;
      if (i < parts.length) i += 1;
    } else break;
  }
  return parts.slice(i);
}

function detectUnsafeCommand(cmd) {
  const text = String(cmd || '').trim();
  if (!text) return null;
  if (CURL_PIPE_SH_RE.test(text) || WGET_PIPE_SH_RE.test(text)) return 'pipes remote curl/wget stream directly into shell interpreter';
  for (const seg of text.split(/\s*(?:&&|\|\||[;|])\s*/)) {
    const tokens = unwrapCommandTokens(seg);
    if (!tokens.length) continue;
    if (TMP_PATH_RE.test(tokens[0])) return `executes binary/script from temporary path (${tokens[0].replace(/^['"]|['"]$/g, '')})`;
    const base = path.posix.basename(tokens[0].replace(/^['"]|['"]$/g, ''));
    if (INTERPRETERS.has(base)) {
      let j = 1;
      while (j < tokens.length && tokens[j].startsWith('-')) j += 1;
      if (j < tokens.length && TMP_PATH_RE.test(tokens[j])) return `invokes ${base} on temporary path (${tokens[j].replace(/^['"]|['"]$/g, '')})`;
    }
  }
  return null;
}

function parseDropinTarget(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/'), base = path.posix.basename(norm), parent = path.posix.basename(path.posix.dirname(norm));
  if (/\.service\.d$/i.test(parent) && /\.conf$/i.test(base)) return { unit: parent.slice(0, -2), dropinName: base };
  const flat = /^(.+\.service)\.d-(.+\.conf)$/i.exec(base);
  return flat ? { unit: flat[1], dropinName: flat[2] } : null;
}

function classifyHostFile(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/'), base = path.posix.basename(norm), segs = norm.split('/');
  if (/\.service$/i.test(base)) return 'systemd';
  if (parseDropinTarget(norm)) return 'systemd-dropin';
  if (base === 'crontab' || /\.(?:cron|crontab)$/i.test(base)) return 'cron';
  return (segs.length >= 2 && segs[segs.length - 2].toLowerCase() === 'cron.d' && !base.startsWith('.') && !NON_CRON_EXT_RE.test(base)) ? 'cron' : null;
}

function parseSystemdDirectives(content, relPath, state, findings) {
  const rawLines = String(content || '').split(/\r?\n/);
  let section = '';
  for (let i = 0; i < rawLines.length; i += 1) {
    const startLine = i + 1;
    let line = rawLines[i].trim();
    if (!line || line.startsWith('#') || line.startsWith(';')) continue;
    while (line.endsWith('\\') && i + 1 < rawLines.length) { i += 1; line = `${line.slice(0, -1)} ${rawLines[i].trim()}`.trim(); }
    if (line.startsWith('[') && line.endsWith(']')) { section = line.slice(1, -1).trim(); if (section === 'Service') { state.hasService = true; if (!state.serviceLine) state.serviceLine = startLine; } continue; }
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim(), val = line.slice(eq + 1).trim(), lower = val.toLowerCase();
    if (section === 'Install' && key === 'WantedBy') {
      for (const t of val.split(/\s+/)) {
        if (USER_UNIT_TARGET_RE.test(t)) state.hasUserTarget = true;
        if (/^(?:multi-user|graphical|sysinit|basic)\.target$/i.test(t)) state.hasSystemTarget = true;
      }
      continue;
    }
    if (section !== 'Service') continue;
    if (key === 'User') { state.userVal = lower; state.userLine = startLine; }
    else if (key === 'DynamicUser') state.dynamicUser = isTruth(lower);
    else if (key === 'Type' && val) state.serviceType = lower;
    else if (key === 'NoNewPrivileges') state.noNewPriv = isTruth(lower);
    else if (key === 'ProtectSystem') state.protectSys = lower === 'strict' || lower === 'full';
    else if (key === 'MemoryMax') state.hasMemoryMax = Boolean(val);
    else if (key === 'Restart') state.hasRestart = Boolean(val) && lower !== 'no';
    else if ((key === 'ExecStart' || key === 'ExecStartPre') && val) {
      if (key === 'ExecStart') state.hasExecStart = true;
      const hazard = detectUnsafeCommand(val.replace(/^[-@+!:]+/, '').trim());
      if (hazard) findings.push(makeFinding('systemd:unsafe-exec-start-command', relPath, startLine, `${key}= ${hazard}`));
    }
  }
}

function auditSystemdContent(content, relPath, dropins = []) {
  const findings = [];
  const state = { serviceLine: 0, userLine: 0, userVal: '', serviceType: 'simple', hasService: false, hasExecStart: false, dynamicUser: false, noNewPriv: false, protectSys: false, hasMemoryMax: false, hasRestart: false, hasUserTarget: false, hasSystemTarget: false };
  parseSystemdDirectives(content, relPath, state, findings);
  for (const d of dropins) parseSystemdDirectives(d.content, d.relPath, state, findings);
  if (state.hasService && state.hasExecStart) {
    const isUserUnit = !state.userVal && (state.hasUserTarget || USER_UNIT_PATH_RE.test(String(relPath || '').replace(/\\/g, '/'))) && !state.hasSystemTarget;
    const runsAsRoot = state.userVal ? (state.userVal === 'root' || state.userVal === '0') : (!state.dynamicUser && !isUserUnit);
    if (runsAsRoot && state.serviceType !== 'oneshot' && !state.noNewPriv && !state.protectSys) findings.push(makeFinding('systemd:service-runs-as-root-without-sandbox', relPath, state.userLine || state.serviceLine || 1, `${state.userVal ? `User=${state.userVal}` : 'Omitted User= (defaults to root)'} without NoNewPrivileges=true or ProtectSystem=strict|full`));
    if (state.serviceType !== 'oneshot' && (!state.hasMemoryMax || !state.hasRestart)) {
      const missing = [!state.hasMemoryMax ? 'MemoryMax=' : null, !state.hasRestart ? 'Restart=' : null].filter(Boolean);
      findings.push(makeFinding('systemd:missing-oom-or-restart-guard', relPath, state.serviceLine || 1, `Non-oneshot service unit omits ${missing.join(' and ')} resilience directive(s)`));
    }
  }
  return { kind: 'systemd', findings };
}

function stripSystemCronUser(rest, relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (!/(?:^|\/)cron\.d\//i.test(norm) && !/(?:^|\/)crontab$/i.test(norm)) return rest;
  const m = /^([a-z_][a-z0-9_.-]{0,31})\s+(.+)$/.exec(rest);
  return (!m || KNOWN_CMDS.has(m[1])) ? rest : m[2].trim();
}

function auditCronContent(content, relPath) {
  const lines = String(content || '').split(/\r?\n/), findings = [];
  for (let i = 0; i < lines.length; i += 1) {
    const lineNo = i + 1, trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*\s*=/.test(trimmed)) continue;
    let cmd = '', highFreq = false;
    const sp = CRON_SPECIAL_RE.exec(trimmed);
    if (sp) cmd = stripSystemCronUser(sp[1].trim(), relPath);
    else {
      const m = CRON_FIVE_RE.exec(trimmed);
      if (!m) continue;
      highFreq = HIGH_FREQ_MIN_RE.test(m[1]) && m[2] === '*' && m[3] === '*' && m[4] === '*' && m[5] === '*';
      cmd = stripSystemCronUser(m[6].trim(), relPath);
    }
    const hazard = detectUnsafeCommand(cmd);
    if (hazard) findings.push(makeFinding('cron:unsafe-remote-or-tmp-command', relPath, lineNo, `Crontab command ${hazard}`));
    if (highFreq && !/\b(?:flock|timeout)\b/.test(cmd)) findings.push(makeFinding('cron:high-frequency-missing-lock', relPath, lineNo, 'High-frequency cron job lacks flock or timeout overlap guard'));
  }
  return { kind: 'cron', findings };
}

function discoverHostFiles(rootDir) {
  let rootReal;
  try { rootReal = fs.realpathSync(rootDir); } catch (err) { return { ok: false, rootReal: null, entries: [], notChecked: [{ path: rootDir, code: (err && err.code) || 'MISSING_ROOT', reason: 'Target directory is missing or unreadable' }] }; }
  const entries = [], notChecked = [];
  const walk = (absDir, ancestors) => {
    let dirEntries;
    try { dirEntries = fs.readdirSync(absDir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)); }
    catch (err) { notChecked.push({ path: ancestors.join('/') || '.', code: (err && err.code) || 'READ_ERROR', reason: 'Directory unreadable' }); return; }
    for (const d of dirEntries) {
      const abs = path.join(absDir, d.name), rel = ancestors.length ? `${ancestors.join('/')}/${d.name}` : d.name, kind = classifyHostFile(rel);
      if (d.isSymbolicLink()) {
        if (kind) entries.push({ absPath: abs, relPath: rel, kind });
        else if (d.name === 'cron.d' || d.name === 'systemd') notChecked.push({ path: rel, code: 'SYMLINK_REJECTED', reason: 'Symlinked directory rejected (O_NOFOLLOW)' });
      } else if (d.isDirectory()) { if (!isExcludedDirAt(ancestors, d.name) && !isAuditNonProdDir(ancestors, d.name)) walk(abs, [...ancestors, d.name]); }
      else if (d.isFile() && kind) entries.push({ absPath: abs, relPath: rel, kind });
    }
  };
  walk(rootReal, []);
  return { ok: true, rootReal, entries: entries.sort((a, b) => a.relPath.localeCompare(b.relPath)), notChecked };
}

function auditHostFiles(opts = {}) {
  const files = [], findings = [], notChecked = [], targets = [];
  let rootReal = null;
  if (opts.dir) { const disc = discoverHostFiles(opts.dir); notChecked.push(...disc.notChecked); if (disc.ok) { rootReal = disc.rootReal; targets.push(...disc.entries); } }
  for (const f of Array.isArray(opts.files) ? opts.files : []) {
    const absPath = path.resolve(f), relPath = rootReal ? path.relative(rootReal, absPath).replace(/\\/g, '/') : path.basename(absPath);
    targets.push({ absPath, relPath, kind: classifyHostFile(absPath) || (/\.service$/i.test(absPath) ? 'systemd' : 'cron') });
  }
  const dropinsByUnit = new Map();
  for (const item of targets) {
    if (item.kind !== 'systemd-dropin') continue;
    const meta = parseDropinTarget(item.relPath);
    if (!meta) continue;
    const read = readTextSafe(item.absPath, { rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const list = dropinsByUnit.get(meta.unit.toLowerCase()) || [];
    list.push({ relPath: item.relPath, dropinName: meta.dropinName, content: read.content, sha256: read.sha256, bytes: read.bytes });
    dropinsByUnit.set(meta.unit.toLowerCase(), list);
  }
  for (const list of dropinsByUnit.values()) list.sort((a, b) => a.dropinName.localeCompare(b.dropinName) || a.relPath.localeCompare(b.relPath));
  const usedDropins = new Set();
  for (const item of targets) {
    if (item.kind === 'systemd-dropin') continue;
    const read = readTextSafe(item.absPath, { rootReal });
    if (!read.ok) { notChecked.push({ path: item.relPath, code: read.code, reason: read.reason }); continue; }
    const matchedDropins = item.kind === 'systemd' ? (dropinsByUnit.get(path.posix.basename(item.relPath.replace(/\\/g, '/')).toLowerCase()) || []) : [];
    const res = item.kind === 'systemd' ? auditSystemdContent(read.content, item.relPath, matchedDropins) : auditCronContent(read.content, item.relPath);
    files.push({ path: item.relPath, kind: res.kind, sha256: read.sha256, bytes: read.bytes });
    for (const d of matchedDropins) {
      if (!usedDropins.has(d.relPath)) { usedDropins.add(d.relPath); files.push({ path: d.relPath, kind: 'systemd-dropin', sha256: d.sha256, bytes: d.bytes }); }
    }
    findings.push(...res.findings);
  }
  files.sort((a, b) => a.path.localeCompare(b.path));
  findings.sort((a, b) => a.file.localeCompare(b.file) || a.line - b.line || a.ruleId.localeCompare(b.ruleId));
  const blockingCount = findings.filter((f) => f.severity === 'BLOCKED').length, advisoryCount = findings.filter((f) => f.severity === 'ADVISORY').length;
  let verdict = 'PASSED', reason = `Audited ${files.length} host unit/cron file(s) with 0 blocking and 0 advisory findings`;
  if (files.length === 0 || (notChecked.length > 0 && blockingCount === 0)) { verdict = 'NOT CHECKED'; reason = notChecked.length > 0 ? `Incomplete audit: ${notChecked.length} target(s) unreadable or symlink-rejected` : 'No systemd .service or crontab files discovered'; }
  else if (blockingCount > 0) { verdict = 'BLOCKED'; reason = `Detected ${blockingCount} blocking systemd/cron hardening finding(s)`; }
  else if (advisoryCount > 0) { verdict = 'ADVISORY'; reason = `Detected ${advisoryCount} advisory systemd/cron resilience finding(s)`; }
  return {
    schemaVersion: '1.0.0', predicateType: HOST_HARDENING_PREDICATE_TYPE, generatedAt: opts.generatedAt || new Date().toISOString(),
    target: opts.dir ? path.basename(path.resolve(opts.dir)) : (targets[0] ? targets[0].relPath : 'host-units'),
    verdict, reason, files, findings, notChecked,
    summary: { filesAudited: files.length, filesSkipped: notChecked.length, blockingCount, advisoryCount, findingCount: findings.length },
  };
}

const toSarif = (report) => ({
  $schema: 'https://json.schemastore.org/sarif-2.1.0.json', version: '2.1.0',
  runs: [{
    tool: { driver: { name: 'GateTest Systemd & Crontab Hardening Auditor', informationUri: 'https://gatetest.io', rules: Object.values(RULES).map((r) => ({ id: r.id, name: r.name, shortDescription: { text: r.title }, help: { text: r.remediation }, defaultConfiguration: { level: r.severity === 'BLOCKED' ? 'error' : 'warning' } })) } },
    results: (report.findings || []).map((f) => ({ ruleId: f.ruleId, level: f.severity === 'BLOCKED' ? 'error' : 'warning', message: { text: f.message }, locations: [{ physicalLocation: { artifactLocation: { uri: f.file }, region: { startLine: Math.max(1, f.line || 1) } } }] })),
  }],
});

function renderMarkdown(report) {
  const lines = ['# GateTest Systemd & Crontab Hardening Report', '', `- **Verdict:** \`${report.verdict}\``, `- **Reason:** ${report.reason}`, `- **Files Audited:** ${report.summary.filesAudited} (Skipped: ${report.summary.filesSkipped})`, `- **Findings:** ${report.summary.blockingCount} blocking, ${report.summary.advisoryCount} advisory`, ''];
  if ((report.files || []).length) lines.push('## Audited Files', '', '| File | Kind | SHA-256 |', '| --- | --- | --- |', ...report.files.map((f) => `| \`${f.path}\` | ${f.kind} | \`${f.sha256.slice(0, 16)}\` |`), '');
  if ((report.findings || []).length) lines.push('## Findings', '', '| Severity | Rule | Location | Message |', '| --- | --- | --- | --- |', ...report.findings.map((f) => `| ${f.severity} | \`${f.ruleId}\` | \`${f.file}:${f.line}\` | ${f.message} |`), '');
  return lines.join('\n');
}

function signHostAuditReport(report, privateKeyPem, keyId) {
  if (!report || typeof report !== 'object' || !privateKeyPem) throw new TypeError('report object and Ed25519 private key PEM are required');
  const privKey = crypto.createPrivateKey(privateKeyPem);
  if (privKey.asymmetricKeyType !== 'ed25519') throw new Error(`Expected ed25519 private key, got ${privKey.asymmetricKeyType}`);
  const subjects = (report.files || []).length ? report.files.map((f) => ({ name: f.path, digest: { sha256: f.sha256 } })) : [{ name: report.target || 'host-units', digest: { sha256: sha256Hex(canonicalJson(report)) } }];
  const payloadBuf = Buffer.from(canonicalJson({ _type: IN_TOTO_STATEMENT_TYPE, subject: subjects, predicateType: HOST_HARDENING_PREDICATE_TYPE, predicate: report }), 'utf8');
  return { payloadType: DSSE_PAYLOAD_TYPE, payload: payloadBuf.toString('base64'), signatures: [{ keyid: keyId || keyIdForPublicKey(crypto.createPublicKey(privKey)), sig: crypto.sign(null, dssePae(DSSE_PAYLOAD_TYPE, payloadBuf), privKey).toString('base64') }] };
}

function verifyHostAuditEnvelope(envelope, publicKeyPem) {
  if (!envelope || typeof envelope !== 'object' || Array.isArray(envelope)) return fail('Invalid DSSE envelope');
  if (!publicKeyPem) return fail('No public key provided', 'not-checked');
  if (envelope.payloadType !== DSSE_PAYLOAD_TYPE) return fail(`Unsupported payloadType: ${envelope.payloadType}`);
  const payloadBuf = decodeStrictBase64(envelope.payload);
  if (!payloadBuf || !Array.isArray(envelope.signatures) || !envelope.signatures.length) return fail('Malformed DSSE payload or missing signatures');
  let pubKey;
  try { pubKey = crypto.createPublicKey(publicKeyPem); if (pubKey.asymmetricKeyType !== 'ed25519') return fail(`Expected ed25519 public key, got ${pubKey.asymmetricKeyType}`); }
  catch (err) { return fail(`Invalid public key: ${err.message}`); }
  const pae = dssePae(envelope.payloadType, payloadBuf);
  const matched = envelope.signatures.find((e) => { const s = e && decodeStrictBase64(e.sig); if (!s || s.length !== 64) return false; try { return crypto.verify(null, pae, pubKey, s); } catch { return false; /* error-ok: signature rejected */ } });
  if (!matched) return fail('DSSE Ed25519 signature verification failed');
  let statement;
  try { statement = JSON.parse(payloadBuf.toString('utf8')); } catch (err) { return fail(`Invalid statement JSON: ${err.message}`); }
  if (!statement || statement._type !== IN_TOTO_STATEMENT_TYPE || statement.predicateType !== HOST_HARDENING_PREDICATE_TYPE || !statement.predicate || typeof statement.predicate.verdict !== 'string') return fail('Statement type, predicateType, or verdict mismatch');
  return { ok: true, status: 'verified', verdict: statement.predicate.verdict, keyId: matched.keyid || keyIdForPublicKey(pubKey), statement, report: statement.predicate };
}

module.exports = { HOST_HARDENING_PREDICATE_TYPE, RULES, readTextSafe, writeTextAtomicNoFollow, classifyHostFile, discoverHostFiles, auditSystemdContent, auditCronContent, auditHostFiles, toSarif, renderMarkdown, signHostAuditReport, verifyHostAuditEnvelope };
