'use strict';

/**
 * Structured static analyzer for AI coding-agent configuration files.
 * Uses JSON.parse and the shared structural shell AST parser (`./ast-bash`)
 * with zero regex security heuristics and strict three-state honesty.
 */

const fs = require('fs');
const path = require('path');
const { parseBashScript, splitShellWords } = require('./ast-bash');

const RULE_IDS = Object.freeze({
  ALLOW_ALL_PERMISSIONS: 'agent-allow-all-permissions',
  HOOK_CURL_PIPE_SHELL: 'agent-hook-curl-pipe-shell',
  SKIP_PERMISSIONS_FLAG: 'agent-skip-permissions-flag',
  UNPINNED_MCP_SERVER: 'agent-unpinned-mcp-server',
});

const S = (...xs) => new Set(xs);
const FETCH_CMDS = S('curl', 'wget');
const SHELL_SINKS = S('sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell', 'ksh', 'ash', 'fish', 'eval');
const SUBSHELL_CMDS = S('sh', 'bash', 'zsh', 'dash', 'pwsh', 'powershell');
const NON_EXEC_CMDS = S('echo', 'printf', ':', 'true');
const SKIP_FLAGS = S('--dangerously-skip-permissions', '--yolo', '--allow-all-tools', '--bypass-permissions');
const BARE_TOOLS = S('bash', 'shell', 'sh', 'zsh', 'cmd', 'powershell', 'pwsh', 'exec', 'terminal');
const WILDCARD_ARGS = S('*', ':*', '*:*', '**');
const ALLOW_KEYS = S('allow', 'allowedTools', 'allowed_tools', 'alwaysAllow', 'always_allow', 'autoApprove', 'auto_approve');
const BOOL_ALLOW_ALL = S('allowAll', 'allow_all', 'allowAllTools', 'allow_all_tools', 'yolo', 'dangerouslySkipPermissions', 'dangerously_skip_permissions', 'bypassPermissions', 'skipPermissions');
const HOOK_META_KEYS = S('command', 'cmd', 'type', 'matcher', 'description');
const NPM_CMDS = S('npx', 'bunx', 'pnpx');
const NPM_PKG_FLAGS = S('-p', '--package');
const NPM_VAL_FLAGS = S('--prefix', '--registry', '--cache', '--userconfig', '--call', '-c');
const UVX_PKG_FLAGS = S('--from', '--with');
const UVX_VAL_FLAGS = S('--python', '-p', '--index-url', '--extra-index-url', '--find-links');
const DOCKER_VAL_FLAGS = S('-e', '--env', '--env-file', '-v', '--volume', '--mount', '-p', '--publish', '-w', '--workdir', '-u', '--user', '--name', '--network', '--net', '--entrypoint', '--platform', '-l', '--label', '-m', '--memory', '--cpus', '--hostname', '-h', '--restart', '--pull', '--shm-size');
const UNPINNED_TAGS = S('latest', 'edge', 'main', 'master', 'nightly', 'canary');
const SHELL_EXTS = S('.sh', '.bash', '.zsh', '.ksh');
const DISCOVERY_PATHS = Object.freeze(['.claude/settings.json', '.claude/settings.local.json', '.mcp.json', 'mcp.json', '.cursor/mcp.json', '.cursor/settings.json', '.cursor/hooks.json', '.vscode/mcp.json', '.agent/settings.json', '.agent/mcp.json', 'opencode.json', 'package.json']);

const isObj = (v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
const isLocal = (s) => s.startsWith('./') || s.startsWith('../') || s.startsWith('/');
const toPosix = (p) => { const s = String(p || '').split(path.sep).join('/').split('\\').join('/'); return s.startsWith('./') ? s.slice(2) : s; };
const baseCmd = (raw) => { const s = String(raw || ''); const i = Math.max(s.lastIndexOf('/'), s.lastIndexOf('\\')); return (i >= 0 ? s.slice(i + 1) : s).toLowerCase(); };
const unquote = (w) => (w.length >= 2 && ((w.startsWith('"') && w.endsWith('"')) || (w.startsWith("'") && w.endsWith("'"))) ? w.slice(1, -1) : w);
const push = (out, ruleId, severity, file, location, evidence, message) => out.push({ ruleId, severity, file, location, evidence, message });
const isCharRange = (s, fn) => Boolean(s) && [...s].every((ch) => fn(ch.charCodeAt(0)));
const isDigits = (s) => isCharRange(s, (c) => c >= 48 && c <= 57);
const isHex64 = (s) => s.length === 64 && isCharRange(s, (c) => (c >= 48 && c <= 57) || (c >= 65 && c <= 70) || (c >= 97 && c <= 102));
const isSemver = (v) => Boolean(v) && !v.includes(' ') && !v.includes('*') && (() => { const p = v.split('+')[0].split('-')[0].split('.'); return p.length === 3 && p.every(isDigits); })();

function isWildcardPermission(entry) {
  const t = typeof entry === 'string' ? entry.trim() : '';
  if (!t) return false;
  if (t === '*' || BARE_TOOLS.has(t.toLowerCase())) return true;
  const open = t.indexOf('(');
  if (open > 0 && t.endsWith(')') && WILDCARD_ARGS.has(t.slice(open + 1, -1).trim())) return true;
  const colon = t.indexOf(':');
  return colon > 0 && t.slice(colon + 1).trim() === '*';
}

function checkPermissions(node, file, loc, out, depth = 0) {
  if (depth > 8 || !isObj(node)) return;
  for (const [k, v] of Object.entries(node)) {
    const cur = loc ? `${loc}.${k}` : k;
    if (BOOL_ALLOW_ALL.has(k) && v === true) {
      push(out, RULE_IDS.ALLOW_ALL_PERMISSIONS, 'high', file, cur, `${k}=true`, `Unrestricted agent permission flag "${k}: true" enables arbitrary execution`);
    } else if ((k === 'defaultMode' || k === 'permissionMode') && v === 'bypassPermissions') {
      push(out, RULE_IDS.ALLOW_ALL_PERMISSIONS, 'high', file, cur, `${k}=${v}`, `Permission mode "${v}" bypasses tool approval checks`);
    } else if (ALLOW_KEYS.has(k)) {
      const list = Array.isArray(v) ? v : (typeof v === 'string' ? [v] : []);
      list.forEach((item, i) => {
        if (isWildcardPermission(item)) push(out, RULE_IDS.ALLOW_ALL_PERMISSIONS, 'high', file, Array.isArray(v) ? `${cur}[${i}]` : cur, String(item), `Wildcard or unrestricted tool permission "${item}" in agent config`);
      });
    } else if (isObj(v) && k !== 'mcpServers' && k !== 'scripts') checkPermissions(v, file, cur, out, depth + 1);
  }
}

function skipPermMatch(tok) {
  const s = String(tok || '').trim();
  if (SKIP_FLAGS.has(s)) return s;
  const eq = s.indexOf('=');
  if (eq <= 0 || !SKIP_FLAGS.has(s.slice(0, eq))) return null;
  const rhs = s.slice(eq + 1).toLowerCase();
  return rhs !== 'false' && rhs !== '0' ? s : null;
}

function analyzeShellCommand(script, file, baseLoc, out, depth = 0) {
  if (depth > 3 || typeof script !== 'string' || !script.trim()) return;
  const ast = parseBashScript(script);
  for (const pipe of ast.pipelines) {
    const srcIdx = pipe.commands.length >= 2 ? pipe.commands.findIndex((c) => FETCH_CMDS.has(baseCmd(c.head))) : -1;
    const sink = srcIdx >= 0 ? pipe.commands.slice(srcIdx + 1).find((c) => SHELL_SINKS.has(baseCmd(c.head))) : null;
    if (sink) {
      const srcName = baseCmd(pipe.commands[srcIdx].head);
      const sinkName = baseCmd(sink.head);
      push(out, RULE_IDS.HOOK_CURL_PIPE_SHELL, 'critical', file, baseLoc || `line ${pipe.line}`, `${srcName} | ${sinkName}`, `Remote content fetched with "${srcName}" is piped directly to shell "${sinkName}"`);
    }
  }
  for (const cmd of ast.commands) {
    const head = baseCmd(cmd.head);
    if (NON_EXEC_CMDS.has(head)) continue;
    for (let i = 1; i < cmd.words.length; i += 1) {
      const val = cmd.words[i].value;
      const hit = skipPermMatch(val);
      if (hit) push(out, RULE_IDS.SKIP_PERMISSIONS_FLAG, 'high', file, baseLoc || `line ${cmd.words[i].line}`, hit, `Dangerous permission-bypass flag "${hit}" passed to "${head || 'command'}"`);
      if (SUBSHELL_CMDS.has(head) && val.startsWith('-') && val.includes('c') && cmd.words[i + 1]) analyzeShellCommand(cmd.words[i + 1].value, file, baseLoc || `line ${cmd.line}`, out, depth + 1);
    }
  }
}

function collectHookCommands(node, loc, out, depth = 0) {
  if (depth > 8 || node === null || node === undefined) return;
  if (typeof node === 'string') { out.push({ command: node, location: loc }); return; }
  if (Array.isArray(node)) { node.forEach((v, i) => collectHookCommands(v, `${loc}[${i}]`, out, depth + 1)); return; }
  if (!isObj(node)) return;
  if (typeof node.command === 'string') out.push({ command: node.command, location: `${loc}.command` });
  if (typeof node.cmd === 'string') out.push({ command: node.cmd, location: `${loc}.cmd` });
  for (const [k, v] of Object.entries(node)) {
    if (!HOOK_META_KEYS.has(k) && (Array.isArray(v) || isObj(v) || typeof v === 'string')) collectHookCommands(v, `${loc}.${k}`, out, depth + 1);
  }
}

const hasNpmPin = (spec) => !spec || isLocal(spec)
  || (spec.indexOf('@sha256:') > 0 ? isHex64(spec.slice(spec.indexOf('@sha256:') + 8))
    : (() => { const at = spec.startsWith('@') ? spec.indexOf('@', 1) : spec.indexOf('@'); return at > 0 && isSemver(spec.slice(at + 1)); })());
const hasPythonPin = (spec) => !spec || isLocal(spec) || (spec.indexOf('==') > 0 && isSemver(spec.slice(spec.indexOf('==') + 2).split(';')[0].trim()));
const isPinnedDocker = (img) => {
  if (!img) return true;
  const sha = img.indexOf('@sha256:');
  if (sha > 0) return isHex64(img.slice(sha + 8));
  const colon = img.indexOf(':', img.lastIndexOf('/') + 1);
  const tag = colon >= 0 ? img.slice(colon + 1).trim() : '';
  return Boolean(tag) && !UNPINNED_TAGS.has(tag.toLowerCase());
};

function extractPkgSpecs(args, pkgFlags, valFlags) {
  const specs = []; let mode = '';
  for (const arg of args) {
    if (mode === 'pkg') { specs.push(arg); mode = ''; continue; }
    if (mode === 'skip') { mode = ''; continue; }
    if (pkgFlags.has(arg)) { mode = 'pkg'; continue; }
    const eq = arg.indexOf('=');
    if (eq > 0 && pkgFlags.has(arg.slice(0, eq))) { specs.push(arg.slice(eq + 1)); continue; }
    if (valFlags.has(arg)) { mode = 'skip'; continue; }
    if (arg.startsWith('-')) continue;
    if (!specs.length) specs.push(arg);
    break;
  }
  return specs;
}

function extractDockerImage(args) {
  const runIdx = args.indexOf('run');
  if (runIdx < 0) return null;
  let skip = false;
  for (let i = runIdx + 1; i < args.length; i += 1) {
    if (skip) { skip = false; continue; }
    if (args[i].startsWith('-')) { if (!args[i].includes('=') && DOCKER_VAL_FLAGS.has(args[i])) skip = true; continue; }
    return args[i];
  }
  return null;
}

function inspectMcpServer(name, entry, file, loc, out) {
  if (!isObj(entry)) return;
  const inv = Array.isArray(entry.command) && entry.command.length
    ? { cmd: String(entry.command[0]), args: entry.command.slice(1).map(String) }
    : typeof entry.command !== 'string' ? { cmd: '', args: [] }
      : Array.isArray(entry.args) ? { cmd: entry.command, args: entry.args.map(String) }
        : (() => { const w = splitShellWords(entry.command).map(unquote); return { cmd: w[0] || '', args: w.slice(1) }; })();
  const head = baseCmd(inv.cmd);
  if (!head) return;
  for (const a of inv.args) {
    const hit = skipPermMatch(a);
    if (hit) push(out, RULE_IDS.SKIP_PERMISSIONS_FLAG, 'high', file, `${loc}.args`, hit, `MCP server "${name}" passes dangerous permission-bypass flag "${hit}"`);
  }
  if (SUBSHELL_CMDS.has(head)) {
    const cIdx = inv.args.findIndex((a) => a.startsWith('-') && a.includes('c'));
    if (cIdx >= 0 && inv.args[cIdx + 1]) analyzeShellCommand(inv.args[cIdx + 1], file, `${loc}.args`, out);
  }
  const flag = (s, kind) => push(out, RULE_IDS.UNPINNED_MCP_SERVER, 'high', file, loc, `${head} ${s}`, `MCP server "${name}" runs unpinned ${kind} "${s}"`);
  if (NPM_CMDS.has(head) || (head === 'npm' && inv.args[0] === 'exec')) {
    for (const s of extractPkgSpecs(head === 'npm' ? inv.args.slice(1) : inv.args, NPM_PKG_FLAGS, NPM_VAL_FLAGS)) if (!hasNpmPin(s)) flag(s, 'npm package');
  } else if (head === 'uvx' || (head === 'pipx' && inv.args[0] === 'run') || (head === 'uv' && inv.args[0] === 'tool' && inv.args[1] === 'run')) {
    const list = head === 'pipx' ? inv.args.slice(1) : (head === 'uv' ? inv.args.slice(2) : inv.args);
    for (const s of extractPkgSpecs(list, UVX_PKG_FLAGS, UVX_VAL_FLAGS)) if (!hasPythonPin(s)) flag(s, 'Python package');
  } else if (head === 'docker' || head === 'podman') {
    const img = extractDockerImage(inv.args);
    if (img && !isPinnedDocker(img)) flag(img, 'container image');
  }
}

function analyzeJsonConfig(file, content) {
  let doc;
  try { doc = JSON.parse(content); } catch (err) { return { ok: false, reason: `invalid-json: ${err && err.message ? err.message : 'parse error'}`, findings: [] }; }
  if (!isObj(doc)) return { ok: false, reason: 'invalid-json-root: expected object', findings: [] };
  const out = []; const base = path.basename(file).toLowerCase();
  checkPermissions(doc, file, '', out);
  if (doc.hooks !== undefined) {
    const hooks = []; collectHookCommands(doc.hooks, 'hooks', hooks);
    for (const h of hooks) analyzeShellCommand(h.command, file, h.location, out);
  }
  if (base === 'package.json' && isObj(doc.scripts)) {
    for (const [k, v] of Object.entries(doc.scripts)) if (typeof v === 'string') analyzeShellCommand(v, file, `scripts.${k}`, out);
  }
  for (const [servers, prefix] of [[doc.mcpServers, 'mcpServers'], [isObj(doc.mcp) ? doc.mcp.servers : null, 'mcp.servers'], [base === 'mcp.json' || base === '.mcp.json' ? doc.servers : null, 'servers']]) {
    if (isObj(servers)) for (const [k, v] of Object.entries(servers)) inspectMcpServer(k, v, file, `${prefix}.${k}`, out);
  }
  return { ok: true, findings: out };
}

function safeStat(p) {
  try { return fs.statSync(p); } catch (err) { return err && err.code ? null : null; }
}

function discoverAgentConfigFiles(dirPath) {
  const found = DISCOVERY_PATHS.map((r) => path.join(dirPath, r)).filter((f) => { const st = safeStat(f); return Boolean(st && st.isFile()); });
  const scriptsDir = path.join(dirPath, '.claude', 'scripts');
  const st = safeStat(scriptsDir);
  if (st && st.isDirectory()) {
    for (const e of fs.readdirSync(scriptsDir, { withFileTypes: true })) if (e.isFile() && SHELL_EXTS.has(path.extname(e.name).toLowerCase())) found.push(path.join(scriptsDir, e.name));
  }
  return found.sort();
}

function analyzeAgentConfigContent(filePath, content) {
  const file = toPosix(filePath);
  const notChecked = (reason) => ({ status: 'NOT CHECKED', findings: [], unparsedFiles: [{ file, reason }], checkedCount: 0 });
  if (typeof content !== 'string') return notChecked('non-string-content');
  const ext = path.extname(file).toLowerCase();
  if (ext === '.json') {
    const res = analyzeJsonConfig(file, content);
    return res.ok ? { status: res.findings.length ? 'BLOCKED' : 'PASSED', findings: res.findings, unparsedFiles: [], checkedCount: 1 } : notChecked(res.reason);
  }
  if (SHELL_EXTS.has(ext) || content.startsWith('#!')) {
    const findings = []; analyzeShellCommand(content, file, '', findings);
    return { status: findings.length ? 'BLOCKED' : 'PASSED', findings, unparsedFiles: [], checkedCount: 1 };
  }
  return notChecked(`unsupported-format:${ext || 'none'}`);
}

function analyzeAgentConfigFiles(filesOrDir) {
  const st = typeof filesOrDir === 'string' ? safeStat(filesOrDir) : null;
  const items = typeof filesOrDir === 'string' ? (st && st.isDirectory() ? discoverAgentConfigFiles(filesOrDir) : [filesOrDir]) : (Array.isArray(filesOrDir) ? filesOrDir : []);
  const findings = []; const unparsedFiles = []; let checkedCount = 0;
  for (const item of items) {
    const filePath = typeof item === 'string' ? item : item && item.path;
    let content = typeof item === 'string' ? null : item && item.content;
    if (typeof item === 'string') {
      try { content = fs.readFileSync(item, 'utf8'); } catch (err) { unparsedFiles.push({ file: toPosix(item), reason: `read-error:${err && err.code ? err.code : 'unknown'}` }); continue; }
    }
    const res = analyzeAgentConfigContent(filePath || '<unknown>', content);
    findings.push(...res.findings); unparsedFiles.push(...res.unparsedFiles); checkedCount += res.checkedCount;
  }
  return { status: findings.length ? 'BLOCKED' : (unparsedFiles.length || checkedCount === 0 ? 'NOT CHECKED' : 'PASSED'), findings, unparsedFiles, checkedCount };
}

module.exports = { RULE_IDS, analyzeAgentConfigContent, analyzeAgentConfigFiles, discoverAgentConfigFiles };
