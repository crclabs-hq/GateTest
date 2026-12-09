'use strict';
/**
 * Structured supply-chain persistence & raw-IP C2 analyzer for npm install hooks
 * (`preinstall`, `install`, `postinstall`, `prepare`) and referenced JS/shell scripts.
 * Uses Acorn AST (JS), `ast-bash` (shell), `parseJsonText` (`package.json`), and `new URL` + `net.isIP`.
 */
const fs = require('fs'); const net = require('net'); const path = require('path'); const acorn = require('acorn');
const { parseBashScript } = require('./ast-bash');
const { parseJsonText } = require('./json-text');

const HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const MAX_FILE = 256 * 1024;
const WRITE_REDIRS = new Set(['>', '>>', '>|', '&>', '&>>']);
const LAUNCHCTL_SUBS = new Set(['load', 'bootstrap', 'submit', 'enable']);
const FETCH_CMDS = new Set(['curl', 'wget', 'fetch', 'http', 'xh', 'iwr', 'irm', 'invoke-webrequest', 'invoke-restmethod', 'lynx', 'aria2c']);
const SHELL_CMDS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh']);
const SSH_ARG_FLAGS = new Set('bcDEeFIiJLlmOopQRSWwM'.split(''));
const NODE_ARG_FLAGS = new Set(['-r', '--require', '--import', '--loader', '-C', '--conditions', '--input-type']);
const FS_WRITE_1 = new Set(['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']);
const FS_WRITE_2 = new Set(['copyFile', 'copyFileSync', 'rename', 'renameSync']);
const NET_METHODS = new Set(['fetch', 'request', 'get', 'post', 'put', 'patch']);
const NET_OBJECTS = new Set(['http', 'https', 'axios', 'got', 'undici', 'superagent', 'globalThis', 'window']);
const normPath = (p) => (typeof p === 'string' ? p.replaceAll('\\', '/').trim().toLowerCase() : '');
const baseCmdName = (raw) => { if (typeof raw !== 'string' || !raw) return ''; const n = raw.replaceAll('\\', '/'); const s = n.slice(n.lastIndexOf('/') + 1).toLowerCase(); return s.endsWith('.exe') ? s.slice(0, -4) : s; };
const isAuthorizedKeysPath = (p) => { const n = normPath(p); return n === '.ssh/authorized_keys' || n === '.ssh/authorized_keys2' || n.endsWith('/.ssh/authorized_keys') || n.endsWith('/.ssh/authorized_keys2'); };
const isLaunchAgentPath = (p) => { const n = normPath(p); return n.includes('library/launchagents') || n.includes('library/launchdaemons'); };
const isPrivateIpv4 = (ip) => { const p = ip.split('.').map(Number); return p.length === 4 && (p[0] === 0 || p[0] === 10 || p[0] === 127 || (p[0] === 172 && p[1] >= 16 && p[1] <= 31) || (p[0] === 192 && p[1] === 168)); };
const addFinding = (out, code, ctx, evidence, message) => out.push({ code, ...ctx, evidence, message });
const cmdParts = (cmd) => { const w = cmd.words.map((x) => x.value); const i = cmd.head ? Math.max(0, w.indexOf(cmd.head)) : 0; return { rawHead: w[i] || '', args: w.slice(i + 1) }; };

function isPublicRawIp(host) {
  if (typeof host !== 'string' || !host) return false;
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  const ver = net.isIP(bare);
  if (ver === 4) return !isPrivateIpv4(bare);
  if (ver !== 6) return false;
  const ip = bare.toLowerCase();
  if (['::1', '::', '0:0:0:0:0:0:0:1', '0:0:0:0:0:0:0:0'].includes(ip)) return false;
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIP(tail) === 4) return !isPrivateIpv4(tail);
    const h = tail.split(':');
    if (h.length === 2) { const a = parseInt(h[0], 16); const b = parseInt(h[1], 16); return !isPrivateIpv4(`${(a >> 8) & 255}.${a & 255}.${(b >> 8) & 255}.${b & 255}`); }
  }
  const f = ip.split(':')[0];
  return !(f.length === 4 && ['fc', 'fd', 'fe8', 'fe9', 'fea', 'feb'].some((p) => f.startsWith(p)));
}
function parsePublicRawIpUrl(raw) {
  if (typeof raw !== 'string') return null;
  const t = raw.trim();
  if (!['http://', 'https://', 'ws://', 'wss://', 'ftp://'].some((s) => t.toLowerCase().startsWith(s))) return null;
  try { const u = new URL(t); return isPublicRawIp(u.hostname) ? u.href : null; } catch (err) { return err ? null : null; }
}
function hasReverseSshFlag(args) {
  for (let i = 0; i < args.length; i += 1) {
    const a = args[i];
    if (a === '--' || !a.startsWith('-') || a === '-') break;
    if (a === '-R') return true;
    if (a === '-o' && args[i + 1]) { if (args[++i].toLowerCase().startsWith('remoteforward')) return true; continue; }
    if (a.startsWith('-o') && a.slice(2).toLowerCase().startsWith('remoteforward')) return true;
    if (a.startsWith('--')) continue;
    for (let j = 1; j < a.length; j += 1) { if (a[j] === 'R') return true; if (SSH_ARG_FLAGS.has(a[j])) { if (j === a.length - 1) i += 1; break; } }
  }
  return false;
}
function extractWriteTargets(head, args) {
  if (head === 'tee' || head === 'plutil' || (head === 'defaults' && args[0] === 'write')) return args.filter((a) => a && !a.startsWith('-'));
  if (head === 'dd') return args.filter((a) => a.startsWith('of=')).map((a) => a.slice(3));
  const out = [];
  if (head === 'cp' || head === 'mv' || head === 'install') {
    const pos = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '-t' && args[i + 1]) out.push(args[++i]);
      else if (args[i].startsWith('--target-directory=')) out.push(args[i].slice(19));
      else if (!args[i].startsWith('-')) pos.push(args[i]);
    }
    if (pos.length >= 2) out.push(pos[pos.length - 1]);
  } else if (head === 'curl' || head === 'wget') {
    const f = head === 'curl' ? '-o' : '-O'; const lf = head === 'curl' ? '--output' : '--output-document';
    for (let i = 0; i < args.length; i += 1) {
      if ((args[i] === f || args[i] === lf) && args[i + 1]) out.push(args[++i]);
      else if (args[i].startsWith(`${lf}=`)) out.push(args[i].slice(lf.length + 1));
    }
  }
  return out;
}
function pushPathFinding(target, ctx, out) {
  if (isAuthorizedKeysPath(target)) addFinding(out, 'authorized-keys-write', ctx, target, `Writes to SSH authorized_keys (${target})`);
  else if (isLaunchAgentPath(target)) addFinding(out, 'launch-agent-persist', ctx, target, `Writes macOS LaunchAgent/LaunchDaemon (${target})`);
}
function analyzeCommandArgs(rawHead, args, redirs, ctx, out) {
  const head = baseCmdName(rawHead);
  for (const r of redirs) if (WRITE_REDIRS.has(r.op) && r.target) pushPathFinding(r.target, ctx, out);
  for (const t of extractWriteTargets(head, args)) pushPathFinding(t, ctx, out);
  if (head === 'launchctl') { const sub = args.find((a) => a && !a.startsWith('-')); if (sub && LAUNCHCTL_SUBS.has(sub.toLowerCase())) addFinding(out, 'launch-agent-persist', ctx, `launchctl ${sub}`, `Installs macOS LaunchAgent via launchctl ${sub}`); }
  if (head === 'schtasks' && args.some((a) => ['/create', '-create', '--create'].includes(a.toLowerCase()))) addFinding(out, 'schtasks-persist', ctx, [rawHead, ...args].join(' ').slice(0, 140), 'Creates Windows scheduled-task persistence via schtasks');
  if ((head === 'ssh' || head === 'autossh') && hasReverseSshFlag(args)) addFinding(out, 'reverse-ssh-tunnel', ctx, [rawHead, ...args].join(' ').slice(0, 140), 'Spawns reverse SSH tunnel (-R / RemoteForward)');
  if (FETCH_CMDS.has(head)) { for (const a of args) { const u = parsePublicRawIpUrl(a.startsWith('-') && a.includes('=') ? a.slice(a.indexOf('=') + 1) : a); if (u) addFinding(out, 'raw-ip-c2-url', ctx, u, `Connects to public raw-IP URL (${u})`); } }
}

function analyzeShellSource(source, file, hook, depth = 0) {
  const ast = parseBashScript(source); const findings = [];
  for (const cmd of ast.commands) {
    const { rawHead, args } = cmdParts(cmd);
    analyzeCommandArgs(rawHead, args, cmd.redirections || [], { hook, file, line: cmd.line }, findings);
    const cIdx = depth < 4 && SHELL_CMDS.has(baseCmdName(rawHead)) ? args.indexOf('-c') : -1;
    if (cIdx >= 0 && args[cIdx + 1]) findings.push(...analyzeShellSource(args[cIdx + 1], file, hook, depth + 1).findings);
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
  if (n.type === 'NewExpression' && n.callee.type === 'Identifier' && n.callee.name === 'URL') return evalText(n.arguments[0], env);
  if (n.type === 'CallExpression') {
    const p = calleeParts(n.callee);
    if ((p.prop === 'join' || p.prop === 'resolve') && (!p.obj || ['path', 'posix', 'win32'].includes(p.obj))) return n.arguments.map((a) => evalText(a, env)).join('/');
  }
  return '';
}
function inspectNetArg(arg, env, ctx, out) {
  const url = parsePublicRawIpUrl(evalText(arg, env));
  if (url) { addFinding(out, 'raw-ip-c2-url', ctx, url, `Connects to public raw-IP URL (${url})`); return; }
  if (!arg || arg.type !== 'ObjectExpression') return;
  for (const p of arg.properties) {
    if (p.type !== 'Property' || p.computed) continue;
    const key = p.key.type === 'Identifier' ? p.key.name : String(p.key.value || ''); const val = evalText(p.value, env);
    const u = (key === 'url' || key === 'href') ? parsePublicRawIpUrl(val) : null;
    if (u) addFinding(out, 'raw-ip-c2-url', ctx, u, `Connects to public raw-IP URL (${u})`);
    else if ((key === 'host' || key === 'hostname') && isPublicRawIp(val)) addFinding(out, 'raw-ip-c2-url', ctx, val, `Connects to public raw-IP host (${val})`);
  }
}
function inspectJsCall(node, env, ctx, out) {
  const { obj, prop } = calleeParts(node.callee); const args = node.arguments || [];
  if (FS_WRITE_1.has(prop)) pushPathFinding(evalText(args[0], env), ctx, out);
  else if (FS_WRITE_2.has(prop)) pushPathFinding(evalText(args[1], env), ctx, out);
  else if ((prop === 'open' || prop === 'openSync') && args[1]) { const fl = evalText(args[1], env).toLowerCase(); if (fl.includes('w') || fl.includes('a')) pushPathFinding(evalText(args[0], env), ctx, out); }
  if ((prop === 'exec' || prop === 'execSync') && args[0]) { const t = evalText(args[0], env); if (t) out.push(...analyzeShellSource(t, ctx.file, ctx.hook).findings); }
  else if (['spawn', 'spawnSync', 'execFile', 'execFileSync'].includes(prop) && args[0]) {
    const bin = evalText(args[0], env); const list = args[1] && args[1].type === 'ArrayExpression' ? args[1].elements.map((e) => evalText(e, env)) : [];
    if (bin) analyzeCommandArgs(bin, list, [], ctx, out);
  }
  if (prop === 'fetch' || prop === 'WebSocket' || (!obj && (prop === 'axios' || prop === 'got')) || (NET_OBJECTS.has(obj) && NET_METHODS.has(prop))) inspectNetArg(args[0], env, ctx, out);
  else if ((obj === 'net' || obj === 'tls') && (prop === 'connect' || prop === 'createConnection')) {
    if (args[0] && args[0].type === 'ObjectExpression') inspectNetArg(args[0], env, ctx, out);
    else if (args[1] && isPublicRawIp(evalText(args[1], env))) addFinding(out, 'raw-ip-c2-url', ctx, evalText(args[1], env), 'Connects to public raw-IP host');
  }
}

function analyzeJsSource(source, file, hook) {
  let ast = null; let lastErr = null;
  for (const sourceType of ['script', 'module']) { try { ast = acorn.parse(source, { ecmaVersion: 'latest', sourceType, allowHashBang: true, allowReturnOutsideFunction: sourceType === 'script', locations: true }); break; } catch (err) { lastErr = err; } }
  if (!ast) return { parsed: false, error: lastErr ? lastErr.message : 'parse failed', findings: [] };
  const env = new Map(); const findings = [];
  const visit = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.type === 'VariableDeclarator' && n.id.type === 'Identifier' && n.init) { const v = evalText(n.init, env); if (v) env.set(n.id.name, v); }
    if (n.type === 'CallExpression' || n.type === 'NewExpression') inspectJsCall(n, env, { hook, file, line: n.loc ? n.loc.start.line : 1 }, findings);
    for (const val of Object.values(n)) { if (Array.isArray(val)) val.forEach(visit); else if (val && typeof val.type === 'string') visit(val); }
  };
  visit(ast);
  return { parsed: true, findings };
}
function extractHookRefs(shellAst) {
  const refs = [];
  for (const cmd of shellAst.commands) {
    const { rawHead, args } = cmdParts(cmd); const head = baseCmdName(rawHead);
    if (head === 'node') {
      for (let i = 0; i < args.length; i += 1) {
        if (['-e', '--eval', '-p', '--print'].includes(args[i]) && args[i + 1]) refs.push({ refType: 'inline-js', code: args[++i] });
        else if (NODE_ARG_FLAGS.has(args[i])) i += 1;
        else if (!args[i].startsWith('-')) { refs.push({ refType: 'js-file', target: args[i] }); break; }
      }
    } else if (SHELL_CMDS.has(head)) {
      for (let i = 0; i < args.length; i += 1) { if (args[i] === '-c') { i += 1; continue; } if (!args[i].startsWith('-')) { refs.push({ refType: 'sh-file', target: args[i] }); break; } }
    } else if (rawHead.startsWith('./') || rawHead.endsWith('.sh')) refs.push({ refType: 'sh-file', target: rawHead });
  }
  return refs;
}
function readContained(pkgDir, target, tryJsExt) {
  const existing = [target, ...(tryJsExt ? [`${target}.js`, `${target}.cjs`, `${target}.mjs`] : [])].map((c) => path.resolve(pkgDir, c)).find((p) => fs.existsSync(p));
  if (!existing) return { missing: true };
  try {
    const base = fs.realpathSync(pkgDir); const real = fs.realpathSync(existing);
    if (!real.startsWith(base + path.sep)) return { error: 'script resolves outside package root' };
    const st = fs.statSync(real);
    return st.isFile() && st.size <= MAX_FILE ? { rel: path.relative(base, real), text: fs.readFileSync(real, 'utf8') } : { error: 'script unreadable or exceeds size limit' };
  } catch (err) { return { error: err.message }; }
}
function analyzeHookRef(pkgDir, hook, ref, findings, unparsedFiles) {
  if (ref.refType === 'inline-js') { const r = analyzeJsSource(ref.code, 'package.json', hook); if (!r.parsed) unparsedFiles.push({ file: `package.json#${hook}`, reason: r.error }); else findings.push(...r.findings); return; }
  const loaded = readContained(pkgDir, ref.target, ref.refType === 'js-file');
  if (loaded.missing) return;
  if (loaded.error) { unparsedFiles.push({ file: ref.target, reason: loaded.error }); return; }
  if (ref.refType === 'js-file') { const r = analyzeJsSource(loaded.text, loaded.rel, hook); if (!r.parsed) unparsedFiles.push({ file: loaded.rel, reason: r.error }); else findings.push(...r.findings); }
  else findings.push(...analyzeShellSource(loaded.text, loaded.rel, hook).findings);
}
function analyzePackagePersistence(pkgDir) {
  const findings = []; const unparsedFiles = []; let pkg;
  try {
    const pkgPath = path.join(pkgDir, 'package.json'); const st = fs.statSync(pkgPath);
    if (!st.isFile() || st.size > MAX_FILE) throw new Error('package.json unreadable or too large');
    pkg = parseJsonText(fs.readFileSync(pkgPath, 'utf8'));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) throw new Error('package.json root must be an object');
  } catch (err) { return { status: 'NOT CHECKED', packageName: path.basename(pkgDir), findings, unparsedFiles: [{ file: 'package.json', reason: err.message }] }; }
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  for (const hook of HOOKS) {
    if (typeof scripts[hook] !== 'string') continue;
    const sh = analyzeShellSource(scripts[hook], 'package.json', hook);
    findings.push(...sh.findings);
    for (const ref of extractHookRefs(sh.ast)) analyzeHookRef(pkgDir, hook, ref, findings, unparsedFiles);
  }
  return { status: unparsedFiles.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED'), packageName: typeof pkg.name === 'string' ? pkg.name : path.basename(pkgDir), findings, unparsedFiles };
}

function scanNodeModulesPersistence(projectRoot, options = {}) {
  const nm = path.join(projectRoot, 'node_modules'); const maxPackages = options.maxPackages || 5000;
  if (!fs.existsSync(nm)) return { status: 'NOT CHECKED', checkedPackages: 0, findings: [], unparsedFiles: [{ file: 'node_modules', reason: 'missing node_modules' }] };
  const dirs = [];
  const walk = (dir, depth) => {
    if (depth > 2 || dirs.length >= maxPackages) return;
    let entries; try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (err) { return err ? undefined : undefined; }
    for (const e of entries) {
      if (dirs.length >= maxPackages || !e.isDirectory() || e.name.startsWith('.')) continue;
      const full = path.join(dir, e.name);
      if (e.name.startsWith('@')) { walk(full, depth); continue; }
      if (fs.existsSync(path.join(full, 'package.json'))) dirs.push(full);
      walk(path.join(full, 'node_modules'), depth + 1);
    }
  };
  walk(nm, 0);
  const findings = []; const unparsedFiles = [];
  for (const dir of dirs) {
    const res = analyzePackagePersistence(dir); const relDir = path.relative(projectRoot, dir);
    for (const f of res.findings) findings.push({ packageName: res.packageName, dir: relDir, ...f });
    for (const u of res.unparsedFiles) unparsedFiles.push({ packageName: res.packageName, dir: relDir, ...u });
  }
  return { status: unparsedFiles.length > 0 ? 'NOT CHECKED' : (findings.length > 0 ? 'BLOCKED' : 'PASSED'), checkedPackages: dirs.length, findings, unparsedFiles };
}

module.exports = { HOOKS, isPublicRawIp, parsePublicRawIpUrl, analyzeShellSource, analyzeJsSource, analyzePackagePersistence, scanNodeModulesPersistence };
