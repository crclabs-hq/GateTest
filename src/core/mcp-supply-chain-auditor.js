'use strict';

/**
 * Unified Offline MCP Server & IDE Extension (VSIX) Supply-Chain Auditor (M4.4).
 * Reuses `mcp-schema-pin.js` (SHA-256 rug-pull pinning, OAuth 2.1/PKCE, RFC 8707 audience,
 * over-broad tool permissions) and `ide-extension-audit.js` (pre-install provenance, hooks,
 * typosquatting, obfuscation, exfiltration). Zero external npm deps, zero network calls.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const zlib = require('node:zlib');
const { isExcludedDirAt } = require('./walk-excludes');
const { verifyMcpLockfile, auditMcpServerConfig } = require('./mcp-schema-pin');
const { auditIdeExtensionDir, HIGH_VALUE_EXTENSIONS } = require('./ide-extension-audit');

const IDE_NS = 'ide-ext';
const MAX_JSON_BYTES = 1024 * 1024;
const MAX_VSIX_BYTES = 16 * 1024 * 1024;
const MAX_VSIX_ENTRY_BYTES = 512 * 1024;
const MAX_VSIX_ENTRIES = 2048;
const MAX_WALK_DEPTH = 12;
const MAX_WALK_FILES = 5000;
const [SIG_LOCAL, SIG_CENTRAL, SIG_EOCD] = [0x04034b50, 0x02014b50, 0x06054b50];
const MCP_CONFIG_NAMES = new Set(['mcp.json', '.mcp.json', 'mcp-servers.json', 'mcp-config.json', 'mcp-tools.json', 'mcp-manifest.json', 'mcp-live-tools.json']);
const JS_EXT_RE = /\.(?:js|cjs|mjs|ts|mts|cts)$/i;
const MCP_SOURCE_HINT_RE = /(?:@modelcontextprotocol|StreamableHTTPServerTransport|SSEServerTransport|createMcpHttpServer|mcpAuthRouter|\.(?:registerTool|addTool|tool)\s*\()/;
const EXT_ID_RE = /^[a-z0-9][a-z0-9-]*\.[a-z0-9][a-z0-9-]*$/i;

const cmpCodepoints = (a, b) => (a < b ? -1 : a > b ? 1 : 0);
const isPlainObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const toPosix = (p) => String(p || '').split(path.sep).join('/');
const isInside = (root, candidate) => candidate === root || candidate.startsWith(root + path.sep);
const mdCell = (v) => String(v == null ? '' : v).replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
const zeroMcpStats = () => ({ lockfilesAudited: 0, configsAudited: 0, sourcesAudited: 0, toolsChecked: 0, serversAudited: 0 });
const zeroIdeStats = () => ({ extensionsAudited: 0, vsixAudited: 0, recommendationFilesAudited: 0 });
const engineVerdict = (targets, blocked, advisory) => (targets === 0 ? 'NOT CHECKED' : blocked > 0 ? 'BLOCKED' : advisory > 0 ? 'ADVISORY' : 'PASSED');
const makeIdeFinding = (slug, verdict, detail) => ({
  engine: 'ide', rule: `${IDE_NS}:${slug}`, ruleId: `${IDE_NS}:${slug}`,
  verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning', ...detail,
});

function levenshtein(a, b) {
  if (a === b) return 0;
  if (!a.length || !b.length) return a.length || b.length;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i += 1) {
    const cur = [i];
    for (let j = 1; j <= b.length; j += 1) cur.push(Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)));
    prev = cur;
  }
  return prev[b.length];
}

function readRegularNoFollow(rootReal, fullPath, maxBytes, mode = 'utf8') {
  const resolved = path.resolve(fullPath);
  if (!isInside(rootReal, resolved)) return { error: 'path_escape_refused' };
  let fd;
  try {
    fd = fs.openSync(resolved, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0));
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) return { error: 'not_regular_file' };
    if (mode !== 'check' && stat.size > maxBytes) return { error: `exceeds_${maxBytes}_bytes` };
    if (!isInside(rootReal, fs.realpathSync(resolved))) return { error: 'symlink_refused' };
    if (mode === 'check') return { ok: true };
    return { data: mode ? fs.readFileSync(fd, mode) : fs.readFileSync(fd), size: stat.size };
  } catch (err) {
    if (err && (err.code === 'ELOOP' || err.code === 'EMLINK')) return { error: 'symlink_refused' };
    return { error: (err && (err.code || err.message)) || 'read_error' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function readJsonNoFollow(rootReal, item, engine, notChecked) {
  const read = readRegularNoFollow(rootReal, item.full, MAX_JSON_BYTES, 'utf8');
  if (read.error) { notChecked.push({ path: item.rel, engine, reason: read.error }); return null; }
  try { return JSON.parse(read.data); } catch {
    notChecked.push({ path: item.rel, engine, reason: 'invalid_json' });
    return null;
  }
}

function walkTargetTree(rootReal, opts) {
  const maxDepth = Number.isInteger(opts.maxDepth) ? opts.maxDepth : MAX_WALK_DEPTH;
  const maxFiles = Number.isInteger(opts.maxFiles) ? opts.maxFiles : MAX_WALK_FILES;
  const found = {
    mcpLockfiles: [], mcpConfigs: [], mcpSources: [],
    vsixFiles: [], extensionsJsonFiles: [], packageJsonFiles: [],
    notChecked: [], symlinksRefused: 0, filesScanned: 0,
  };
  const walk = (dir, ancestors, depth) => {
    if (depth > maxDepth || found.filesScanned >= maxFiles) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => cmpCodepoints(a.name, b.name)); } catch (err) {
      found.notChecked.push({ path: toPosix(path.relative(rootReal, dir)) || '.', engine: 'walker', reason: err.code || 'readdir_error' });
      return;
    }
    for (const entry of entries) {
      if (found.filesScanned >= maxFiles) break;
      const full = path.join(dir, entry.name);
      const rel = toPosix(path.relative(rootReal, full));
      if (entry.isSymbolicLink()) { found.symlinksRefused += 1; found.notChecked.push({ path: rel, engine: 'walker', reason: 'symlink_refused' }); continue; }
      if (entry.isDirectory()) {
        if (entry.name !== '.vscode' && isExcludedDirAt(ancestors, entry.name)) continue;
        let dirReal;
        try { dirReal = fs.realpathSync(full); } catch { continue; }
        if (!isInside(rootReal, dirReal)) { found.symlinksRefused += 1; found.notChecked.push({ path: rel, engine: 'walker', reason: 'symlink_refused' }); continue; }
        walk(full, [...ancestors, entry.name], depth + 1);
        continue;
      }
      if (!entry.isFile()) continue;
      found.filesScanned += 1;
      const lower = entry.name.toLowerCase();
      const dirRel = toPosix(path.dirname(rel));
      if (lower === 'mcp-lock.json' || lower.endsWith('.mcp-lock.json')) found.mcpLockfiles.push({ full, rel, dirRel });
      else if (MCP_CONFIG_NAMES.has(lower) || (/^mcp[-_.].+\.json$/i.test(lower) && !lower.includes('lock'))) found.mcpConfigs.push({ full, rel, dirRel });
      else if (lower.endsWith('.vsix')) found.vsixFiles.push({ full, rel });
      else if (lower === 'extensions.json') found.extensionsJsonFiles.push({ full, rel });
      else if (lower === 'package.json') found.packageJsonFiles.push({ full, rel, dirFull: dir, dirRel });
      else if (JS_EXT_RE.test(lower) && !lower.includes('.test.') && !lower.includes('.spec.')) found.mcpSources.push({ full, rel });
    }
  };
  walk(rootReal, [], 0);
  return found;
}

function extractLiveToolsFromConfig(parsed) {
  const out = [];
  const pushArr = (arr) => {
    if (Array.isArray(arr)) for (const t of arr) if (isPlainObject(t) && typeof t.name === 'string' && t.name.trim()) out.push(t);
  };
  if (Array.isArray(parsed)) { pushArr(parsed); return out; }
  if (!isPlainObject(parsed)) return out;
  pushArr(parsed.tools);
  if (isPlainObject(parsed.mcpServers)) for (const srv of Object.values(parsed.mcpServers)) if (isPlainObject(srv)) pushArr(srv.tools);
  if (Array.isArray(parsed.servers)) for (const srv of parsed.servers) if (isPlainObject(srv)) pushArr(srv.tools);
  return out;
}

function parseZipEntries(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 22 || buf.readUInt32LE(0) !== SIG_LOCAL) return { error: 'invalid_vsix_zip_header' };
  let eocdOff = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65557); i -= 1) if (buf.readUInt32LE(i) === SIG_EOCD) { eocdOff = i; break; }
  if (eocdOff < 0) return { error: 'missing_zip_eocd' };
  const count = buf.readUInt16LE(eocdOff + 10);
  if (count > MAX_VSIX_ENTRIES) return { error: 'vsix_entry_limit_exceeded' };
  const cdSize = buf.readUInt32LE(eocdOff + 12);
  const cdOff = buf.readUInt32LE(eocdOff + 16);
  if (cdOff + cdSize > eocdOff) return { error: 'corrupt_zip_central_dir' };
  const entries = new Map();
  const unsafePaths = [];
  for (let i = 0, pos = cdOff; i < count; i += 1) {
    if (pos + 46 > cdOff + cdSize || buf.readUInt32LE(pos) !== SIG_CENTRAL) return { error: 'corrupt_zip_entry_header' };
    const nameEnd = pos + 46 + buf.readUInt16LE(pos + 28);
    if (nameEnd > cdOff + cdSize) return { error: 'truncated_zip_entry_name' };
    const name = buf.subarray(pos + 46, nameEnd).toString('utf8');
    const meta = { method: buf.readUInt16LE(pos + 10), compSize: buf.readUInt32LE(pos + 20), uncompSize: buf.readUInt32LE(pos + 24), localOff: buf.readUInt32LE(pos + 42) };
    pos = nameEnd + buf.readUInt16LE(pos + 30) + buf.readUInt16LE(pos + 32);
    if (name.includes('\0') || name.startsWith('/') || name.startsWith('\\') || name.split(/[\\/]/).includes('..')) unsafePaths.push(name);
    else entries.set(name, meta);
  }
  return { entries, unsafePaths };
}

function readZipEntryBuffer(buf, meta) {
  if (!meta) return null;
  if (meta.uncompSize > MAX_VSIX_ENTRY_BYTES) return { error: 'vsix_entry_too_large' };
  if (meta.localOff + 30 > buf.length || buf.readUInt32LE(meta.localOff) !== SIG_LOCAL) return { error: 'corrupt_local_header' };
  const start = meta.localOff + 30 + buf.readUInt16LE(meta.localOff + 26) + buf.readUInt16LE(meta.localOff + 28);
  const end = start + meta.compSize;
  if (end > buf.length) return { error: 'truncated_entry_payload' };
  const slice = buf.subarray(start, end);
  if (meta.method === 0) return { data: slice };
  if (meta.method !== 8) return { error: `unsupported_zip_method_${meta.method}` };
  try { return { data: zlib.inflateRawSync(slice, { maxOutputLength: MAX_VSIX_ENTRY_BYTES }) }; } catch { return { error: 'zip_inflate_failed' }; }
}

const isIdeExtensionManifest = (pkg) => isPlainObject(pkg) && (
  (isPlainObject(pkg.engines) && typeof pkg.engines.vscode === 'string')
  || (isPlainObject(pkg.contributes) && Object.keys(pkg.contributes).length > 0)
  || (Array.isArray(pkg.activationEvents) && pkg.activationEvents.length > 0)
);

function checkManifestProvenanceAndPermissions(pkg, fileRel, extensionId, findings, opts) {
  const pub = typeof pkg.publisher === 'string' ? pkg.publisher.trim() : '';
  if (!pub) findings.push(makeIdeFinding('missing-publisher-provenance', 'BLOCKED', { file: fileRel, extensionId, message: `IDE extension manifest "${fileRel}" is missing a verified "publisher" field` }));
  else if (Array.isArray(opts.allowedPublishers) && opts.allowedPublishers.length > 0 && !opts.allowedPublishers.includes(pub.toLowerCase())) {
    findings.push(makeIdeFinding('untrusted-publisher', 'BLOCKED', { file: fileRel, extensionId, message: `IDE extension publisher "${pub}" is not in the allowedPublishers policy list` }));
  }
  const hasWildcard = Array.isArray(pkg.activationEvents) && pkg.activationEvents.includes('*');
  const untrusted = isPlainObject(pkg.capabilities) && isPlainObject(pkg.capabilities.untrustedWorkspaces) && pkg.capabilities.untrustedWorkspaces.supported === true;
  if (hasWildcard && untrusted) findings.push(makeIdeFinding('untrusted-workspace-wildcard', 'BLOCKED', { file: fileRel, extensionId, message: `IDE extension "${extensionId || fileRel}" combines wildcard "*" activation with untrustedWorkspaces.supported=true` }));
  else if (hasWildcard) findings.push(makeIdeFinding('wildcard-activation', 'ADVISORY', { file: fileRel, extensionId, message: `IDE extension "${extensionId || fileRel}" requests eager wildcard "*" activation on every workspace` }));
}

function normalizeIdeDirFindings(dirRes, dirRel, findings) {
  const base = dirRel === '.' ? '' : dirRel;
  for (const f of dirRes.findings || []) {
    const verdict = f.severity === 'error' ? 'BLOCKED' : 'ADVISORY';
    findings.push({
      engine: 'ide', rule: f.rule, ruleId: f.rule, verdict, severity: verdict === 'BLOCKED' ? 'error' : 'warning',
      file: toPosix(path.posix.join(base, f.file || 'package.json')), extensionId: dirRes.extensionId, message: f.message,
      ...(f.suggestion ? { suggestion: f.suggestion } : {}),
    });
  }
}

function auditVsixFile(rootReal, vsix, findings, notChecked, opts) {
  const read = readRegularNoFollow(rootReal, vsix.full, MAX_VSIX_BYTES, null);
  if (read.error) { notChecked.push({ path: vsix.rel, engine: 'ide', reason: read.error }); return false; }
  const parsed = parseZipEntries(read.data);
  if (parsed.error) { notChecked.push({ path: vsix.rel, engine: 'ide', reason: parsed.error }); return false; }
  if (parsed.unsafePaths.length > 0) {
    findings.push(makeIdeFinding('vsix-path-traversal', 'BLOCKED', { file: vsix.rel, message: `VSIX archive "${vsix.rel}" contains unsafe path traversal entry (${parsed.unsafePaths[0]})` }));
    return true;
  }
  const pkgEntry = readZipEntryBuffer(read.data, parsed.entries.get('extension/package.json'));
  if (!pkgEntry || pkgEntry.error) { notChecked.push({ path: vsix.rel, engine: 'ide', reason: (pkgEntry && pkgEntry.error) || 'missing_extension_package_json' }); return false; }
  let pkg;
  try { pkg = JSON.parse(pkgEntry.data.toString('utf8')); } catch { notChecked.push({ path: vsix.rel, engine: 'ide', reason: 'invalid_vsix_package_json' }); return false; }
  const xmlEntry = readZipEntryBuffer(read.data, parsed.entries.get('extension.vsixmanifest'));
  const pubMatch = xmlEntry && xmlEntry.data && xmlEntry.data.toString('utf8').match(/\bPublisher="([^"]+)"/i);
  if (pubMatch && pkg.publisher && pubMatch[1].toLowerCase() !== String(pkg.publisher).toLowerCase()) {
    findings.push(makeIdeFinding('vsix-manifest-mismatch', 'BLOCKED', { file: vsix.rel, message: `VSIX manifest publisher "${pubMatch[1]}" disagrees with package.json publisher "${pkg.publisher}"` }));
  }
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gt-vsix-audit-'));
  try {
    fs.writeFileSync(path.join(stageDir, 'package.json'), pkgEntry.data);
    const mainRel = typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main.replace(/^\.\//, '') : 'extension.js';
    const normMain = path.posix.normalize(mainRel);
    if (normMain.startsWith('..') || path.posix.isAbsolute(normMain)) {
      findings.push(makeIdeFinding('vsix-path-traversal', 'BLOCKED', { file: vsix.rel, message: `VSIX "main" escapes extension root (${mainRel})` }));
    } else {
      const mainEntry = readZipEntryBuffer(read.data, parsed.entries.get(`extension/${normMain}`));
      if (mainEntry && mainEntry.data) {
        const dest = path.join(stageDir, normMain);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        fs.writeFileSync(dest, mainEntry.data);
      }
    }
    const dirRes = auditIdeExtensionDir(stageDir);
    normalizeIdeDirFindings(dirRes, vsix.rel, findings);
    checkManifestProvenanceAndPermissions(pkg, `${vsix.rel}!extension/package.json`, dirRes.extensionId, findings, opts);
    return true;
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }
}

function auditExtensionsJson(rootReal, recFile, findings, notChecked, opts) {
  const parsed = readJsonNoFollow(rootReal, recFile, 'ide', notChecked);
  const recs = Array.isArray(parsed && parsed.recommendations) ? parsed.recommendations : [];
  if (recs.length === 0) return false;
  for (const rawId of recs) {
    if (typeof rawId !== 'string' || !EXT_ID_RE.test(rawId.trim())) {
      findings.push(makeIdeFinding('invalid-extension-id', 'BLOCKED', { file: recFile.rel, extensionId: String(rawId || ''), message: `Malformed IDE extension recommendation "${String(rawId || '')}"` }));
      continue;
    }
    const extId = rawId.trim().toLowerCase();
    const [pub, name] = extId.split('.');
    if (Array.isArray(opts.allowedPublishers) && opts.allowedPublishers.length > 0 && !opts.allowedPublishers.includes(pub)) {
      findings.push(makeIdeFinding('untrusted-publisher', 'BLOCKED', { file: recFile.rel, extensionId: extId, message: `Recommended extension "${extId}" publisher "${pub}" is outside allowedPublishers` }));
    }
    if (!HIGH_VALUE_EXTENSIONS.includes(extId)) {
      for (const legit of HIGH_VALUE_EXTENSIONS) {
        const [legitPub, legitName] = legit.split('.');
        const dFull = levenshtein(extId, legit);
        const dName = levenshtein(name, legitName);
        if ((dFull > 0 && dFull <= 2) || (name === legitName && pub !== legitPub) || (dName > 0 && dName <= 1 && name.length >= 6)) {
          findings.push(makeIdeFinding('typosquat-suspect', 'BLOCKED', { file: recFile.rel, extensionId: extId, message: `Recommended extension "${extId}" closely mimics verified extension "${legit}"` }));
          break;
        }
      }
    }
  }
  return true;
}

function openRootDir(targetDir) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return { error: 'targetDir must be a non-empty directory path' };
  let fd;
  try {
    const rootReal = fs.realpathSync(targetDir);
    fd = fs.openSync(rootReal, fs.constants.O_RDONLY);
    return fs.fstatSync(fd).isDirectory() ? { rootReal } : { error: 'not_directory' };
  } catch (err) {
    return { error: (err && (err.code || err.message)) || 'invalid_target_dir' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch { /* already closed */ } }
  }
}

function auditMcpTargets(rootReal, tree, findings, notChecked, mcpStats, opts) {
  const liveToolsByDir = new Map();
  const allLiveTools = [];
  for (const cfgFile of tree.mcpConfigs) {
    const parsed = readJsonNoFollow(rootReal, cfgFile, 'mcp', notChecked);
    if (!parsed) continue;
    const tools = extractLiveToolsFromConfig(parsed);
    if (tools.length > 0) { allLiveTools.push(...tools); liveToolsByDir.set(cfgFile.dirRel, [...(liveToolsByDir.get(cfgFile.dirRel) || []), ...tools]); }
    const cfgRes = auditMcpServerConfig(parsed);
    if (cfgRes.verdict !== 'NOT CHECKED') {
      mcpStats.configsAudited += 1;
      mcpStats.serversAudited += cfgRes.auditedServers || 0;
      for (const f of cfgRes.findings) findings.push({ engine: 'mcp', file: cfgFile.rel, ...f });
    }
  }
  const candidateSources = [];
  for (const src of tree.mcpSources) {
    const read = readRegularNoFollow(rootReal, src.full, MAX_JSON_BYTES, 'utf8');
    if (read.error) { if (read.error === 'symlink_refused') tree.symlinksRefused += 1; notChecked.push({ path: src.rel, engine: 'mcp', reason: read.error }); continue; }
    if (opts.scanAllJsSources || /(?:^|\/|[-_.])mcp(?:[-_.]|\/|$)/i.test(src.rel) || MCP_SOURCE_HINT_RE.test(read.data)) candidateSources.push({ filePath: src.rel, code: read.data });
  }
  if (candidateSources.length > 0) {
    const srcRes = auditMcpServerConfig(null, candidateSources);
    mcpStats.sourcesAudited += srcRes.auditedSources || 0;
    for (const s of srcRes.skippedSources || []) notChecked.push({ path: s.file, engine: 'mcp', reason: s.reason });
    for (const f of srcRes.findings) findings.push({ engine: 'mcp', ...f });
  }
  const extraLive = Array.isArray(opts.liveTools) ? opts.liveTools : null;
  for (const lf of tree.mcpLockfiles) {
    const lockObj = readJsonNoFollow(rootReal, lf, 'mcp', notChecked);
    if (!lockObj) continue;
    const live = extraLive || liveToolsByDir.get(lf.dirRel) || (allLiveTools.length > 0 ? allLiveTools : null);
    if (!live || live.length === 0) { notChecked.push({ path: lf.rel, engine: 'mcp', reason: 'lockfile_without_live_tool_manifest' }); continue; }
    const pinRes = verifyMcpLockfile(live, lockObj);
    if (pinRes.verdict === 'NOT CHECKED') { notChecked.push({ path: lf.rel, engine: 'mcp', reason: pinRes.reason || 'unverifiable_lockfile' }); continue; }
    mcpStats.lockfilesAudited += 1;
    mcpStats.toolsChecked += pinRes.checkedTools || 0;
    for (const f of pinRes.findings) findings.push({ engine: 'mcp', file: lf.rel, ...f });
  }
}

function auditMcpAndIdeSupplyChain(targetDir, opts = {}) {
  const findings = [];
  const notChecked = [];
  const root = openRootDir(targetDir);
  if (root.error) {
    notChecked.push({ path: '.', engine: 'auditor', reason: root.error });
    return buildResult(findings, notChecked, { filesScanned: 0, symlinksRefused: 0 }, zeroMcpStats(), zeroIdeStats());
  }
  const { rootReal } = root;
  const tree = walkTargetTree(rootReal, opts);
  notChecked.push(...tree.notChecked);
  const mcpStats = zeroMcpStats();
  const ideStats = zeroIdeStats();
  auditMcpTargets(rootReal, tree, findings, notChecked, mcpStats, opts);

  for (const pkgFile of tree.packageJsonFiles) {
    const read = readRegularNoFollow(rootReal, pkgFile.full, MAX_JSON_BYTES, 'utf8');
    if (read.error) { notChecked.push({ path: pkgFile.rel, engine: 'ide', reason: read.error }); continue; }
    let pkg;
    try { pkg = JSON.parse(read.data); } catch { continue; }
    if (!isIdeExtensionManifest(pkg)) continue;
    const mainRel = typeof pkg.main === 'string' && pkg.main.trim() ? pkg.main : 'extension.js';
    const mainFull = path.resolve(pkgFile.dirFull, mainRel);
    if (!isInside(rootReal, mainFull) || !isInside(pkgFile.dirFull, mainFull)) {
      ideStats.extensionsAudited += 1;
      findings.push(makeIdeFinding('path-traversal-entrypoint', 'BLOCKED', { file: pkgFile.rel, message: `IDE extension manifest "${pkgFile.rel}" entrypoint "${mainRel}" escapes extension root` }));
      continue;
    }
    const entryCheck = readRegularNoFollow(rootReal, mainFull, MAX_JSON_BYTES, 'check');
    if (entryCheck.error === 'symlink_refused' || entryCheck.error === 'path_escape_refused') {
      tree.symlinksRefused += 1;
      notChecked.push({ path: toPosix(path.relative(rootReal, mainFull)), engine: 'ide', reason: entryCheck.error });
      continue;
    }
    const dirRes = auditIdeExtensionDir(pkgFile.dirFull);
    if (dirRes.status === 'not-checked') { notChecked.push({ path: pkgFile.rel, engine: 'ide', reason: 'ide_manifest_not_checked' }); continue; }
    ideStats.extensionsAudited += 1;
    normalizeIdeDirFindings(dirRes, pkgFile.dirRel, findings);
    checkManifestProvenanceAndPermissions(pkg, pkgFile.rel, dirRes.extensionId, findings, opts);
  }
  for (const vsix of tree.vsixFiles) if (auditVsixFile(rootReal, vsix, findings, notChecked, opts)) ideStats.vsixAudited += 1;
  for (const rec of tree.extensionsJsonFiles) if (auditExtensionsJson(rootReal, rec, findings, notChecked, opts)) ideStats.recommendationFilesAudited += 1;
  return buildResult(findings, notChecked, tree, mcpStats, ideStats);
}

function buildResult(findings, notChecked, tree, mcpStats, ideStats) {
  findings.sort((a, b) => cmpCodepoints(`${a.engine}:${a.file || ''}:${a.ruleId}:${a.message}`, `${b.engine}:${b.file || ''}:${b.ruleId}:${b.message}`));
  const count = (eng, v) => findings.filter((f) => f.engine === eng && f.verdict === v).length;
  const [mcpBlocked, mcpAdvisory, ideBlocked, ideAdvisory] = [count('mcp', 'BLOCKED'), count('mcp', 'ADVISORY'), count('ide', 'BLOCKED'), count('ide', 'ADVISORY')];
  const mcpTargets = mcpStats.lockfilesAudited + mcpStats.configsAudited + mcpStats.sourcesAudited;
  const ideTargets = ideStats.extensionsAudited + ideStats.vsixAudited + ideStats.recommendationFilesAudited;
  const blockedFindings = mcpBlocked + ideBlocked;
  const advisoryFindings = mcpAdvisory + ideAdvisory;
  const verdict = engineVerdict(mcpTargets + ideTargets, blockedFindings, advisoryFindings);
  if (mcpTargets + ideTargets === 0 && notChecked.length === 0) {
    notChecked.push({ path: '.', engine: 'auditor', reason: 'No MCP server configs, lockfiles, or IDE extension manifests discovered' });
  }
  return {
    verdict, ok: verdict === 'PASSED',
    mcpSummary: { verdict: engineVerdict(mcpTargets, mcpBlocked, mcpAdvisory), ...mcpStats, blocked: mcpBlocked, advisory: mcpAdvisory },
    ideSummary: { verdict: engineVerdict(ideTargets, ideBlocked, ideAdvisory), ...ideStats, blocked: ideBlocked, advisory: ideAdvisory },
    findings, notChecked,
    stats: {
      filesScanned: tree.filesScanned || 0, mcpTargets, ideTargets, symlinksRefused: tree.symlinksRefused || 0,
      totalFindings: findings.length, blockedFindings, advisoryFindings, notCheckedCount: notChecked.length,
    },
  };
}

function renderMcpSupplyChainMarkdown(auditResult) {
  if (!isPlainObject(auditResult)) return '# MCP & IDE Supply-Chain Audit\n\nVerdict: **NOT CHECKED** (invalid audit result).\n';
  const { verdict = 'NOT CHECKED', mcpSummary = {}, ideSummary = {}, findings = [], notChecked = [], stats = {} } = auditResult;
  const lines = [
    '# MCP & IDE Extension Supply-Chain Audit', '', '## Executive Posture', '',
    `- **Overall Verdict:** \`${verdict}\``,
    `- **MCP Security Posture:** \`${mcpSummary.verdict || 'NOT CHECKED'}\` (${stats.mcpTargets || 0} target(s): ${mcpSummary.lockfilesAudited || 0} lockfile(s), ${mcpSummary.configsAudited || 0} config(s), ${mcpSummary.sourcesAudited || 0} source(s))`,
    `- **IDE Extension / VSIX Posture:** \`${ideSummary.verdict || 'NOT CHECKED'}\` (${stats.ideTargets || 0} target(s): ${ideSummary.extensionsAudited || 0} unpacked, ${ideSummary.vsixAudited || 0} VSIX, ${ideSummary.recommendationFilesAudited || 0} recommendations)`,
    `- **Findings:** ${stats.blockedFindings || 0} blocking, ${stats.advisoryFindings || 0} advisory, ${stats.notCheckedCount || 0} not checked (${stats.symlinksRefused || 0} symlink(s) refused)`,
    '', '## Per-Server & VSIX Findings', '',
  ];
  if (findings.length === 0) {
    lines.push(verdict === 'PASSED'
      ? 'No blocking or advisory supply-chain findings across audited MCP servers and IDE extensions.'
      : 'No auditable MCP server or IDE extension targets completed verification (reported as `NOT CHECKED`).');
  } else {
    lines.push('| Engine | Verdict | Rule | Target | Detail |', '| --- | --- | --- | --- | --- |');
    for (const f of findings) lines.push(`| ${mdCell(f.engine)} | ${mdCell(f.verdict)} | \`${mdCell(f.ruleId || f.rule)}\` | ${mdCell(f.server || f.extensionId || f.tool || f.file || '-')} | ${mdCell(f.message)} |`);
  }
  if (notChecked.length > 0) {
    lines.push('', '## Not Checked / Refused Items', '');
    for (const item of notChecked) lines.push(`- \`${mdCell(item.path)}\` (${mdCell(item.engine)}): ${mdCell(item.reason)}`);
  }
  return `${lines.join('\n')}\n`;
}

module.exports = { auditMcpAndIdeSupplyChain, renderMcpSupplyChainMarkdown };
