'use strict';
/**
 * Static supply-chain persistence & C2 analyzer for extension entry points
 * (VS Code + browser extensions) and AI agent / Git / Husky hooks (GT-S.8).
 * Uses Acorn/TS ESTree AST, `ast-bash`, `parseJsonText`, and `O_NOFOLLOW`
 * safe file reads with realpath containment. Zero `eval`, zero ReDoS, zero egress.
 */
const fs = require('fs'); const path = require('path'); const acorn = require('acorn');
const { parseBashScript } = require('./ast-bash');
const { parseJsonText } = require('./json-text');
const { tsToEstree } = require('./ts-estree-adapter');
const { typescriptStatus } = require('./typescript-parser');
const { analyzeShellSource, analyzeJsSource, isPublicRawIp, parsePublicRawIpUrl } = require('./supply-chain-persistence');

const MAX_FILE = 256 * 1024;
const MAX_WALK_DEPTH = 2;
const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'coverage', '.gatetest']);
const FETCH_CMDS = new Set(['curl', 'wget', 'fetch', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod']);
const NET_EXFIL_CMDS = new Set(['curl', 'wget', 'fetch', 'nc', 'ncat', 'socat', 'scp', 'rsync']);
const SHELL_SINKS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'eval', 'iex', 'invoke-expression', 'python', 'python3', 'node', 'perl']);
const POWERSHELL_CMDS = new Set(['powershell', 'pwsh']);
const PS_ENC_FLAGS = new Set(['-e', '-en', '-enc', '-enco', '-encodedcommand']);
const WRITE_REDIRS = new Set(['>', '>>', '>|', '&>', '&>>']);
const FS_WRITE_1 = new Set(['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']);
const FS_WRITE_2 = new Set(['copyFile', 'copyFileSync', 'rename', 'renameSync']);
const FS_READ_1 = new Set(['readFile', 'readFileSync', 'createReadStream']);
const NET_METHODS = new Set(['fetch', 'request', 'get', 'post', 'put', 'patch', 'sendBeacon']);
const NET_OBJECTS = new Set(['http', 'https', 'axios', 'got', 'undici', 'superagent', 'globalThis', 'window', 'navigator']);
const SHELL_PROFILE_TAILS = ['/.bashrc', '/.zshrc', '/.bash_profile', '/.profile', '/.zprofile'];
const CREDENTIAL_MARKERS = ['.ssh/id_', '.aws/credentials', '.npmrc', '.git-credentials', '.kube/config'];
const SHELL_BIN_NAMES = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'powershell', 'pwsh']);
const NODE_ARG_FLAGS = new Set(['-r', '--require', '--import', '--loader', '-C', '--conditions', '--input-type']);

const normPath = (p) => (typeof p === 'string' ? p.replaceAll('\\', '/').trim().toLowerCase() : '');
const baseCmdName = (raw) => { if (typeof raw !== 'string' || !raw) return ''; const n = raw.replaceAll('\\', '/'); const s = n.slice(n.lastIndexOf('/') + 1).toLowerCase(); return s.endsWith('.exe') ? s.slice(0, -4) : s; };
const isShellProfilePath = (p) => { const n = normPath(p); return SHELL_PROFILE_TAILS.some((t) => n === t.slice(1) || n.endsWith(t)); };
const isAuthorizedKeysPath = (p) => { const n = normPath(p); return n === '.ssh/authorized_keys' || n === '.ssh/authorized_keys2' || n.endsWith('/.ssh/authorized_keys') || n.endsWith('/.ssh/authorized_keys2'); };
const isLaunchAgentPath = (p) => { const n = normPath(p); return n.includes('library/launchagents') || n.includes('library/launchdaemons'); };
const hasCredentialPath = (text) => { const n = normPath(text); return CREDENTIAL_MARKERS.some((m) => n.includes(m)); };
const cmdParts = (cmd) => { const w = (cmd.words || []).map((x) => x.value); const i = cmd.head ? Math.max(0, w.indexOf(cmd.head)) : 0; return { rawHead: w[i] || '', args: w.slice(i + 1) }; };

function readFileNoFollow(filePath, rootReal, maxBytes = MAX_FILE) {
  const resolved = path.resolve(filePath);
  const lexRel = path.relative(rootReal, resolved);
  if (lexRel === '..' || lexRel.startsWith(`..${path.sep}`) || path.isAbsolute(lexRel)) {
    return { notChecked: true, reason: 'path_traversal', error: 'path_traversal: path resolves outside root directory' };
  }
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd;
  try {
    fd = fs.openSync(resolved, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return { notChecked: true, reason: 'non_regular_file', error: 'not a regular file' };
    if (st.size > maxBytes) return { notChecked: true, reason: 'size_limit', error: `exceeds size limit (${maxBytes} bytes)` };
    const real = fs.realpathSync(resolved);
    if (real !== rootReal && !real.startsWith(rootReal + path.sep)) {
      return { notChecked: true, reason: 'path_traversal', error: 'path_traversal: path resolves outside root directory' };
    }
    const chunks = []; let total = 0; const buf = Buffer.allocUnsafe(Math.min(maxBytes + 1, 65536));
    while (total <= maxBytes) {
      const n = fs.readSync(fd, buf, 0, Math.min(buf.length, (maxBytes + 1) - total), null);
      if (n === 0) break;
      total += n;
      if (total > maxBytes) return { notChecked: true, reason: 'size_limit', error: `exceeds size limit (${maxBytes} bytes)` };
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return { rel: path.relative(rootReal, real).replaceAll('\\', '/'), text: Buffer.concat(chunks, total).toString('utf8') };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) return { missing: true };
    if (err && err.code === 'ELOOP') return { notChecked: true, reason: 'symlink_refused', error: 'symlink refused (O_NOFOLLOW)' };
    if (err && err.code === 'ENXIO') return { notChecked: true, reason: 'non_regular_file', error: 'not a regular file (FIFO/device refused)' };
    return { notChecked: true, reason: 'unreadable', error: err && err.message ? err.message : 'unreadable file' };
  } finally {
    if (fd !== undefined) { try { fs.closeSync(fd); } catch (closeErr) { void closeErr; } }
  }
}

function addUniqueFinding(out, finding) {
  const key = `${finding.code}|${finding.file}|${finding.line}|${finding.hook}`;
  if (!out.some((f) => `${f.code}|${f.file}|${f.line}|${f.hook}` === key)) out.push(finding);
}

function inspectShellPipeline(pipe, file, hook, out) {
  const cmds = Array.isArray(pipe && pipe.commands) ? pipe.commands : [];
  for (let i = 0; i < cmds.length - 1; i += 1) {
    const left = cmdParts(cmds[i]); const right = cmdParts(cmds[i + 1]);
    const lh = baseCmdName(left.rawHead); const rh = baseCmdName(right.rawHead);
    if (FETCH_CMDS.has(lh) && SHELL_SINKS.has(rh)) {
      addUniqueFinding(out, { code: 'shell-pipe-c2', hook, file, line: cmds[i].line || 1, evidence: `${left.rawHead} | ${right.rawHead}`, message: `Downloads remote payload via ${lh} and pipes directly into ${rh}` });
    }
    if (lh === 'base64' && left.args.some((a) => a === '-d' || a === '--decode' || a === '-D') && SHELL_SINKS.has(rh)) {
      addUniqueFinding(out, { code: 'base64-shell-exec', hook, file, line: cmds[i].line || 1, evidence: `${left.rawHead} ${left.args.join(' ')} | ${right.rawHead}`.slice(0, 140), message: `Decodes base64 payload and pipes directly into ${rh}` });
    }
    if (rh === 'crontab' && !right.args.includes('-l')) {
      addUniqueFinding(out, { code: 'crontab-persist', hook, file, line: cmds[i + 1].line || 1, evidence: `${left.rawHead} | crontab ${right.args.join(' ')}`.slice(0, 140), message: 'Installs scheduled-job persistence via crontab stdin pipe' });
    }
  }
}

/** Analyze a shell command or script for persistence & C2 indicators. */
function analyzeCommandPersistence(source, file, hook, depth = 0) {
  const base = analyzeShellSource(source, file, hook, depth);
  const findings = [...base.findings];
  const ast = base.ast || parseBashScript(source);
  let seesCredRead = false; let seesNetExfil = false; let credLine = 1;

  for (const pipe of ast.pipelines || []) inspectShellPipeline(pipe, file, hook, findings);
  for (const cmd of ast.commands || []) {
    const { rawHead, args } = cmdParts(cmd); const head = baseCmdName(rawHead); const line = cmd.line || 1;
    const joined = [rawHead, ...args].join(' ');
    if (hasCredentialPath(joined)) { seesCredRead = true; credLine = line; }
    if (NET_EXFIL_CMDS.has(head)) seesNetExfil = true;
    for (const r of cmd.redirections || []) {
      if (WRITE_REDIRS.has(r.op) && r.target && isShellProfilePath(r.target)) addUniqueFinding(findings, { code: 'shell-profile-persist', hook, file, line, evidence: r.target, message: `Modifies shell startup profile (${r.target})` });
      if (r.target && hasCredentialPath(r.target)) { seesCredRead = true; credLine = line; }
    }
    if (head === 'tee' || head === 'cp' || head === 'mv' || (head === 'sed' && args.some((a) => a === '-i' || a.startsWith('-i')))) {
      for (const a of args) if (a && !a.startsWith('-') && isShellProfilePath(a)) addUniqueFinding(findings, { code: 'shell-profile-persist', hook, file, line, evidence: a, message: `Modifies shell startup profile (${a})` });
    }
    if (POWERSHELL_CMDS.has(head) && args.some((a) => PS_ENC_FLAGS.has(a.toLowerCase()))) {
      addUniqueFinding(findings, { code: 'powershell-encoded-exec', hook, file, line, evidence: joined.slice(0, 140), message: 'Executes encoded PowerShell command (-EncodedCommand / -enc)' });
    }
    if (head === 'crontab' && args.length > 0 && !args.every((a) => a === '-l' || a === '-u' || a === '-r')) {
      const uIdx = args.indexOf('-u');
      if (args.some((a, idx) => a === '-' || (!a.startsWith('-') && idx !== uIdx + 1))) {
        addUniqueFinding(findings, { code: 'crontab-persist', hook, file, line, evidence: joined.slice(0, 140), message: 'Installs scheduled-job persistence via crontab' });
      }
    }
    if (depth < 3 && SHELL_SINKS.has(head)) {
      const cIdx = args.indexOf('-c');
      if (cIdx >= 0 && args[cIdx + 1]) for (const sub of analyzeCommandPersistence(args[cIdx + 1], file, hook, depth + 1).findings) addUniqueFinding(findings, sub);
    }
  }
  if (seesCredRead && seesNetExfil) {
    addUniqueFinding(findings, { code: 'credential-exfil', hook, file, line: credLine, evidence: 'credential path + outbound network command', message: 'Reads sensitive credential file alongside outbound network transfer' });
  }
  return { ast, findings };
}

function calleeParts(c) {
  if (!c) return { obj: null, prop: null };
  if (c.type === 'Identifier') return { obj: null, prop: c.name };
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
    const o = c.object.type === 'Identifier' ? c.object.name : (c.object.type === 'MemberExpression' && c.object.property.type === 'Identifier' ? c.object.property.name : null);
    return { obj: o, prop: c.property.name };
  }
  return { obj: null, prop: null };
}

function evalText(n, env) {
  if (!n) return '';
  if (n.type === 'Literal') return typeof n.value === 'string' ? n.value : '';
  if (n.type === 'Identifier') return env.get(n.name) || '';
  if (n.type === 'TemplateLiteral') return n.quasis.map((q, i) => (q.value.cooked || q.value.raw || '') + (n.expressions[i] ? evalText(n.expressions[i], env) : '')).join('');
  if (n.type === 'BinaryExpression' && n.operator === '+') return evalText(n.left, env) + evalText(n.right, env);
  if (n.type === 'CallExpression') {
    const p = calleeParts(n.callee);
    if ((p.prop === 'join' || p.prop === 'resolve') && (!p.obj || ['path', 'posix', 'win32'].includes(p.obj))) return n.arguments.map((a) => evalText(a, env)).join('/');
  }
  return '';
}

function containsBase64Decode(node) {
  if (!node || typeof node !== 'object') return false;
  if (node.type === 'CallExpression') {
    const { obj, prop } = calleeParts(node.callee);
    if (prop === 'atob') return true;
    if (obj === 'Buffer' && prop === 'from') {
      const enc = node.arguments && node.arguments[1];
      if (enc && enc.type === 'Literal' && String(enc.value).toLowerCase() === 'base64') return true;
    }
  }
  for (const val of Object.values(node)) {
    if (Array.isArray(val) && val.some(containsBase64Decode)) return true;
    if (val && typeof val.type === 'string' && containsBase64Decode(val)) return true;
  }
  return false;
}

function parseScriptAst(source, file) {
  if (!/\.(?:[cm]?ts|tsx)$/i.test(file || '')) {
    let lastErr = null;
    for (const sourceType of ['script', 'module']) {
      try { return { parsed: true, ast: acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true, locations: true }) }; }
      catch (err) { lastErr = err; }
    }
    return { parsed: false, error: lastErr ? lastErr.message : 'parse failed', ast: null };
  }
  const st = typescriptStatus();
  if (!st.available) return { parsed: false, error: st.reason, ast: null };
  try {
    const ts = require(st.path);
    const sf = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, /\.tsx$/i.test(file) ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    if (Array.isArray(sf.parseDiagnostics) && sf.parseDiagnostics.length > 0) return { parsed: false, error: 'TypeScript syntax error', ast: null };
    return { parsed: true, ast: tsToEstree(sf, sf, ts) };
  } catch (err) { return { parsed: false, error: err && err.message ? err.message : 'TypeScript parse failed', ast: null }; }
}

function pushPersistWrite(target, hook, file, line, findings) {
  if (!target) return;
  if (isShellProfilePath(target)) addUniqueFinding(findings, { code: 'shell-profile-persist', hook, file, line, evidence: target, message: `Modifies shell startup profile (${target})` });
  else if (isAuthorizedKeysPath(target)) addUniqueFinding(findings, { code: 'authorized-keys-write', hook, file, line, evidence: target, message: `Writes to SSH authorized_keys (${target})` });
  else if (isLaunchAgentPath(target)) addUniqueFinding(findings, { code: 'launch-agent-persist', hook, file, line, evidence: target, message: `Writes macOS LaunchAgent/LaunchDaemon (${target})` });
}

function inspectRawIpNetArg(arg, env, hook, file, line, findings) {
  const url = parsePublicRawIpUrl(evalText(arg, env));
  if (url) { addUniqueFinding(findings, { code: 'raw-ip-c2-url', hook, file, line, evidence: url, message: `Connects to public raw-IP URL (${url})` }); return; }
  if (!arg || arg.type !== 'ObjectExpression') return;
  for (const p of arg.properties || []) {
    if (p.type !== 'Property' || p.computed) continue;
    const key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value || ''); const val = evalText(p.value, env);
    const u = (key === 'url' || key === 'href') ? parsePublicRawIpUrl(val) : null;
    if (u) addUniqueFinding(findings, { code: 'raw-ip-c2-url', hook, file, line, evidence: u, message: `Connects to public raw-IP URL (${u})` });
    else if ((key === 'host' || key === 'hostname') && isPublicRawIp(val)) addUniqueFinding(findings, { code: 'raw-ip-c2-url', hook, file, line, evidence: val, message: `Connects to public raw-IP host (${val})` });
  }
}

/** Analyze a JS/TS extension entry point or hook script using Acorn/TS ESTree AST. */
function analyzeEntryPointJs(source, file, hook) {
  const parsed = parseScriptAst(source, file);
  if (!parsed.parsed) return { parsed: false, error: parsed.error, findings: [] };
  const base = /\.(?:[cm]?ts|tsx)$/i.test(file || '') ? { parsed: true, findings: [] } : analyzeJsSource(source, file, hook);
  const findings = [...base.findings]; const env = new Map();
  let credReadLine = 0; let outboundNet = false; let rawSocketLine = 0; let spawnsShell = false;

  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) { const v = evalText(n.init, env); if (v) env.set(n.id.name, v); }
    if (n.type === 'CallExpression' || n.type === 'NewExpression') {
      const { obj, prop } = calleeParts(n.callee); const args = n.arguments || []; const line = n.loc ? n.loc.start.line : 1;
      if (FS_WRITE_1.has(prop)) pushPersistWrite(evalText(args[0], env), hook, file, line, findings);
      else if (FS_WRITE_2.has(prop)) pushPersistWrite(evalText(args[1], env), hook, file, line, findings);
      else if ((prop === 'open' || prop === 'openSync') && args[1]) { const fl = evalText(args[1], env).toLowerCase(); if (fl.includes('w') || fl.includes('a')) pushPersistWrite(evalText(args[0], env), hook, file, line, findings); }
      if (FS_READ_1.has(prop) && hasCredentialPath(evalText(args[0], env))) credReadLine = credReadLine || line;
      if ((prop === 'exec' || prop === 'execSync') && args[0]) {
        const cmdText = evalText(args[0], env);
        if (cmdText) for (const f of analyzeCommandPersistence(cmdText, file, hook).findings) addUniqueFinding(findings, { ...f, line });
      } else if (['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(prop) && args[0]) {
        const bin = evalText(args[0], env);
        const list = args[1] && args[1].type === 'ArrayExpression' ? args[1].elements.map((e) => evalText(e, env)) : [];
        if (SHELL_BIN_NAMES.has(baseCmdName(bin))) spawnsShell = true;
        if (bin) {
          const reconstructed = [bin, ...list.map((a) => (a.includes(' ') ? JSON.stringify(a) : a))].join(' ');
          for (const f of analyzeCommandPersistence(reconstructed, file, hook).findings) addUniqueFinding(findings, { ...f, line });
        }
      }
      if (prop === 'WebSocket' || ((obj === 'net' || obj === 'tls') && (prop === 'connect' || prop === 'createConnection'))) {
        rawSocketLine = rawSocketLine || line; outboundNet = true;
        if (prop === 'WebSocket' || (args[0] && args[0].type === 'ObjectExpression')) inspectRawIpNetArg(args[0], env, hook, file, line, findings);
        else if (args[1] && isPublicRawIp(evalText(args[1], env))) addUniqueFinding(findings, { code: 'raw-ip-c2-url', hook, file, line, evidence: evalText(args[1], env), message: 'Connects to public raw-IP host' });
      } else if (prop === 'fetch' || prop === 'XMLHttpRequest' || (!obj && (prop === 'axios' || prop === 'got')) || (NET_OBJECTS.has(obj) && NET_METHODS.has(prop))) {
        outboundNet = true; inspectRawIpNetArg(args[0], env, hook, file, line, findings);
      }
      if ((prop === 'eval' || prop === 'Function' || (obj === 'vm' && prop && prop.startsWith('runIn'))) && args.some(containsBase64Decode)) {
        addUniqueFinding(findings, { code: 'obfuscated-exec', hook, file, line, evidence: `${obj ? `${obj}.` : ''}${prop}(base64)`, message: 'Executes base64-decoded payload dynamically' });
      }
    }
    for (const val of Object.values(n)) { if (Array.isArray(val)) val.forEach(visit); else if (val && typeof val.type === 'string') visit(val); }
  };
  visit(parsed.ast);
  if (rawSocketLine && spawnsShell) addUniqueFinding(findings, { code: 'reverse-shell-c2', hook, file, line: rawSocketLine, evidence: 'net/WebSocket + shell spawn', message: 'Pairs raw socket/WebSocket connection with interactive shell spawn (reverse shell shape)' });
  if (credReadLine && outboundNet) addUniqueFinding(findings, { code: 'credential-exfil', hook, file, line: credReadLine, evidence: 'credential read + outbound network call', message: 'Reads sensitive credentials (.ssh/.aws/.npmrc) and performs outbound network requests' });
  return { parsed: true, findings };
}

function collectCandidateDirs(projectRoot) {
  const dirs = [];
  const walk = (dir, depth) => {
    dirs.push(dir);
    if (depth >= MAX_WALK_DEPTH) return;
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { void err; return; }
    for (const e of entries) if (e.isDirectory() && !SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(path.join(dir, e.name), depth + 1);
  };
  walk(projectRoot, 0);
  return dirs;
}

function inspectEntryFile(extDir, rootReal, relTarget, hookLabel, findings, unparsedFiles) {
  if (typeof relTarget !== 'string' || !relTarget.trim()) return 0;
  const full = path.resolve(extDir, relTarget.trim());
  const loaded = readFileNoFollow(full, rootReal);
  if (loaded.missing) return 0;
  if (loaded.error) { unparsedFiles.push({ file: path.relative(rootReal, full).replaceAll('\\', '/'), reason: loaded.error }); return 0; }
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/i.test(loaded.rel)) return 0;
  const res = analyzeEntryPointJs(loaded.text, loaded.rel, hookLabel);
  if (!res.parsed) unparsedFiles.push({ file: loaded.rel, reason: res.error || 'JS parse failed' });
  else for (const f of res.findings) addUniqueFinding(findings, { ...f, surface: 'extension' });
  return 1;
}

/** Scan VS Code and browser extension manifests and their entry-point scripts. */
function analyzeExtensionEntryPoints(projectRoot) {
  const findings = []; const unparsedFiles = []; let checkedTargets = 0; let rootReal;
  try { rootReal = fs.realpathSync(projectRoot); }
  catch (err) { return { status: 'NOT CHECKED', checkedTargets: 0, findings, unparsedFiles: [{ file: '.', reason: err.message }] }; }

  for (const dir of collectCandidateDirs(rootReal)) {
    const pkgLoaded = readFileNoFollow(path.join(dir, 'package.json'), rootReal);
    if (!pkgLoaded.missing) {
      if (pkgLoaded.error) unparsedFiles.push({ file: path.relative(rootReal, path.join(dir, 'package.json')).replaceAll('\\', '/'), reason: pkgLoaded.error });
      else {
        try {
          const pkg = parseJsonText(pkgLoaded.text);
          const isVscode = pkg && typeof pkg === 'object' && pkg.engines && typeof pkg.engines.vscode === 'string' && (Array.isArray(pkg.activationEvents) || (pkg.contributes && typeof pkg.contributes === 'object'));
          if (isVscode) for (const field of ['main', 'browser']) if (typeof pkg[field] === 'string') checkedTargets += inspectEntryFile(dir, rootReal, pkg[field], `vscode:${field}`, findings, unparsedFiles);
        } catch (err) { unparsedFiles.push({ file: pkgLoaded.rel, reason: err.message }); }
      }
    }
    const mfLoaded = readFileNoFollow(path.join(dir, 'manifest.json'), rootReal);
    if (!mfLoaded.missing) {
      if (mfLoaded.error) unparsedFiles.push({ file: path.relative(rootReal, path.join(dir, 'manifest.json')).replaceAll('\\', '/'), reason: mfLoaded.error });
      else {
        try {
          const mf = parseJsonText(mfLoaded.text);
          if (mf && typeof mf === 'object' && (mf.manifest_version === 2 || mf.manifest_version === 3)) {
            const bg = mf.background && typeof mf.background === 'object' ? mf.background : {};
            if (typeof bg.service_worker === 'string') checkedTargets += inspectEntryFile(dir, rootReal, bg.service_worker, 'browser:service_worker', findings, unparsedFiles);
            if (Array.isArray(bg.scripts)) for (const s of bg.scripts) checkedTargets += inspectEntryFile(dir, rootReal, s, 'browser:background', findings, unparsedFiles);
            if (Array.isArray(mf.content_scripts)) for (const cs of mf.content_scripts) for (const s of (cs && Array.isArray(cs.js) ? cs.js : [])) checkedTargets += inspectEntryFile(dir, rootReal, s, 'browser:content_script', findings, unparsedFiles);
          }
        } catch (err) { unparsedFiles.push({ file: mfLoaded.rel, reason: err.message }); }
      }
    }
  }
  return { status: unparsedFiles.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED'), checkedTargets, findings, unparsedFiles };
}

function collectHookCommands(obj, prefix, out) {
  if (!obj || typeof obj !== 'object') return;
  if (Array.isArray(obj)) { for (const item of obj) collectHookCommands(item, prefix, out); return; }
  for (const key of ['command', 'bash', 'powershell']) if (typeof obj[key] === 'string' && obj[key].trim()) out.push({ hook: prefix, command: obj[key] });
  for (const [k, v] of Object.entries(obj)) if (k !== 'command' && k !== 'bash' && k !== 'powershell' && v && typeof v === 'object') collectHookCommands(v, prefix ? `${prefix}.${k}` : k, out);
}

function inspectReferencedScripts(ast, rootReal, hookFile, hookLabel, findings, unparsedFiles) {
  for (const cmd of ast.commands || []) {
    const { rawHead, args } = cmdParts(cmd); const head = baseCmdName(rawHead); let target = null; let isJs = false;
    if (head === 'node') {
      for (let i = 0; i < args.length; i += 1) {
        if (['-e', '--eval', '-p', '--print'].includes(args[i]) && args[i + 1]) {
          const inline = analyzeEntryPointJs(args[++i], hookFile, hookLabel);
          if (!inline.parsed) unparsedFiles.push({ file: `${hookFile}#${hookLabel}`, reason: inline.error || 'JS parse failed' });
          else for (const f of inline.findings) addUniqueFinding(findings, { ...f, surface: 'agent-hook' });
        } else if (NODE_ARG_FLAGS.has(args[i])) i += 1;
        else if (!args[i].startsWith('-')) { target = args[i]; isJs = true; break; }
      }
    } else if (SHELL_SINKS.has(head)) {
      for (let i = 0; i < args.length; i += 1) { if (args[i] === '-c') { i += 1; continue; } if (!args[i].startsWith('-')) { target = args[i]; break; } }
    } else if (rawHead.startsWith('./') || rawHead.endsWith('.sh')) target = rawHead;
    if (!target) continue;
    const loaded = readFileNoFollow(path.resolve(rootReal, target), rootReal);
    if (loaded.missing) continue;
    if (loaded.error) { unparsedFiles.push({ file: target, reason: loaded.error }); continue; }
    if (isJs) {
      const r = analyzeEntryPointJs(loaded.text, loaded.rel, hookLabel);
      if (!r.parsed) unparsedFiles.push({ file: loaded.rel, reason: r.error || 'JS parse failed' });
      else for (const f of r.findings) addUniqueFinding(findings, { ...f, surface: 'agent-hook' });
    } else for (const f of analyzeCommandPersistence(loaded.text, loaded.rel, hookLabel).findings) addUniqueFinding(findings, { ...f, surface: 'agent-hook' });
  }
}

/** Scan AI agent hook configs (.claude, .cursor, .github/hooks) and Git/Husky hooks. */
function analyzeAgentHooks(projectRoot) {
  const findings = []; const unparsedFiles = []; let checkedTargets = 0; let rootReal;
  try { rootReal = fs.realpathSync(projectRoot); }
  catch (err) { return { status: 'NOT CHECKED', checkedTargets: 0, findings, unparsedFiles: [{ file: '.', reason: err.message }] }; }

  const jsonHookFiles = ['.claude/settings.json', '.claude/settings.local.json', '.cursor/hooks.json'];
  try {
    for (const e of fs.readdirSync(path.join(rootReal, '.github', 'hooks'), { withFileTypes: true })) {
      if (!e.isDirectory() && e.name.endsWith('.json')) jsonHookFiles.push(`.github/hooks/${e.name}`);
    }
  } catch (err) { if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) unparsedFiles.push({ file: '.github/hooks', reason: err.message }); }

  for (const rel of jsonHookFiles) {
    const loaded = readFileNoFollow(path.join(rootReal, rel), rootReal);
    if (loaded.missing) continue;
    if (loaded.error) { unparsedFiles.push({ file: rel, reason: loaded.error }); continue; }
    let parsed;
    try { parsed = parseJsonText(loaded.text); } catch (err) { unparsedFiles.push({ file: rel, reason: err.message }); continue; }
    checkedTargets += 1;
    const cmds = [];
    const rootNode = parsed && typeof parsed === 'object' ? (parsed.hooks && typeof parsed.hooks === 'object' ? parsed.hooks : (rel.startsWith('.github/hooks/') ? parsed : null)) : null;
    if (rootNode) collectHookCommands(rootNode, rel, cmds);
    for (const c of cmds) {
      const r = analyzeCommandPersistence(c.command, rel, c.hook);
      for (const f of r.findings) addUniqueFinding(findings, { ...f, surface: 'agent-hook' });
      inspectReferencedScripts(r.ast, rootReal, rel, c.hook, findings, unparsedFiles);
    }
  }

  for (const hookDirRel of ['.git/hooks', '.husky']) {
    const dir = path.join(rootReal, hookDirRel);
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); }
    catch (err) { if (!err || (err.code !== 'ENOENT' && err.code !== 'ENOTDIR')) unparsedFiles.push({ file: hookDirRel, reason: err.message }); continue; }
    for (const e of entries) {
      if (e.isDirectory() || e.name.endsWith('.sample') || e.name.startsWith('.') || e.name === '_') continue;
      const rel = `${hookDirRel}/${e.name}`;
      const loaded = readFileNoFollow(path.join(dir, e.name), rootReal);
      if (loaded.missing) continue;
      if (loaded.error) { unparsedFiles.push({ file: rel, reason: loaded.error }); continue; }
      checkedTargets += 1;
      const r = analyzeCommandPersistence(loaded.text, rel, `${hookDirRel}:${e.name}`);
      for (const f of r.findings) addUniqueFinding(findings, { ...f, surface: 'agent-hook' });
      inspectReferencedScripts(r.ast, rootReal, rel, `${hookDirRel}:${e.name}`, findings, unparsedFiles);
    }
  }
  return { status: unparsedFiles.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED'), checkedTargets, findings, unparsedFiles };
}

function scanExtensionsAndAgentHooks(projectRoot) {
  const ext = analyzeExtensionEntryPoints(projectRoot); const hooks = analyzeAgentHooks(projectRoot);
  const findings = [...ext.findings, ...hooks.findings]; const unparsedFiles = [...ext.unparsedFiles, ...hooks.unparsedFiles];
  const checkedTargets = ext.checkedTargets + hooks.checkedTargets;
  return { status: unparsedFiles.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED'), checkedTargets, findings, unparsedFiles, extensions: ext, agentHooks: hooks };
}

module.exports = { readFileNoFollow, analyzeCommandPersistence, analyzeEntryPointJs, analyzeExtensionEntryPoints, analyzeAgentHooks, scanExtensionsAndAgentHooks };
