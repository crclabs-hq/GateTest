/**
 * Supply-chain detonation — Stage 0 static install-script heuristics and cache.
 * ADR-023 (GT-F.163): offline static analysis over npm and PyPI artifacts using
 * acorn AST parsing for JS install scripts (clean | malicious | not_checked).
 */
'use strict';

const acorn = require('acorn');

const STAGE0_SCORER_VERSION = 'stage0.v1';
const SUPPORTED_ECOSYSTEMS = new Set(['npm', 'pypi']);
const NPM_HOOKS = ['preinstall', 'install', 'postinstall', 'prepare'];
const NET_MODULES = new Set([
  'http', 'https', 'net', 'dns', 'tls', 'dgram',
  'axios', 'got', 'undici', 'node-fetch', 'superagent', 'cross-fetch', 'needle', 'phin',
]);
const isNetModule = (name) => typeof name === 'string' && NET_MODULES.has(name.replace(/^node:/, ''));
const isChildProcessModule = (name) => typeof name === 'string' && name.replace(/^node:/, '') === 'child_process';
const EXEC_FUNCS = new Set(['exec', 'execSync', 'spawn', 'spawnSync', 'execFile', 'execFileSync']);
const WRITE_FUNCS = new Set(['writeFile', 'writeFileSync', 'appendFile', 'appendFileSync', 'createWriteStream']);

const SENSITIVE_ENV_RE = /^(?:NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|PYPI_TOKEN|TWINE_PASSWORD|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|ANTHROPIC_API_KEY|DATABASE_URL)$|(?:_TOKEN|_SECRET|_PASSWORD|_API_KEY|_PRIVATE_KEY|SECRET_KEY|AUTH_TOKEN)$/i;
const SENSITIVE_PATH_RE = /(?:\.ssh\/id_|\.ssh\/config|\.aws\/credentials|\.aws\/config|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.kube\/config|\.docker\/config\.json|\/etc\/shadow|\/proc\/self\/environ|['"]\.aws['"][\s,/]+['"]credentials['"]|['"]\.ssh['"][\s,/]+['"]id_|['"]\.kube['"][\s,/]+['"]config['"]|['"]\.docker['"][\s,/]+['"]config\.json['"])/i;
const PERSISTENCE_PATH_RE = /(?:\.ssh\/authorized_keys|LaunchAgents|LaunchDaemons|\/etc\/cron|crontab|\.bashrc|\.zshrc|\.profile|systemd\/system)/i;
const FETCH_CMD_RE = /\b(?:curl|wget)\b/i;
const PS_FETCH_CMD_RE = /\b(?:iwr|irm|Invoke-WebRequest|Invoke-RestMethod)\b/i;
const BASE64_DEC_RE = /\bbase64\s+(?:-d|--decode)\b/i;
const INTERP_START_RE = /^(?:sudo\s+)?(?:(?:\/[\w.-]+)+\/|env\s+)?(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b/i;
const PS_IEX_START_RE = /^(?:iex|Invoke-Expression)\b/i;
const PS_ENC_RE = /\bpowershell(?:\.exe)?\b[^\n]{0,200}\s-(?:enc|encodedcommand|e)\s+[A-Za-z0-9+/=]{16,}/i;
const RUN_NEXT_RE = /^(?:chmod\s+(?:-[a-zA-Z]+\s+)*(?:[augo]*\+[rws]*x\b|[0-7]?(?:[1357][0-7]{2}|[0-7][1357][0-7]|[0-7]{2}[1357])\b)|(?:(?:\/[\w.-]+)+\/)?(?:(?:ba|z|da|k)?sh|node|python3?|perl|ruby)\b|\.\/)/i;
const REVERSE_SHELL_RE = /(?:\/dev\/(?:tcp|udp)\/|\b(?:nc|ncat|netcat)\b[^\n]{0,200}\s-e\s|\bmkfifo\b[^\n]{0,200}\bnc\b|\bsocat\b[^\n]{0,200}\bexec:)/i;
const SHELL_NET_RE = /\b(?:curl|wget|nc|ncat|nslookup|dig)\b/i;
const SHELL_CRED_RE = /(?:\.ssh\/id_|\.ssh\/config|\.aws\/credentials|\.npmrc|\.pypirc|\.netrc|\.git-credentials|\.kube\/config|\.docker\/config\.json|\$\{?(?:NPM_TOKEN|NODE_AUTH_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|ANTHROPIC_API_KEY)\b|\bprintenv\b|\$\(\s*env\s*\)|`\s*env\s*`|\benv\s*\|)/i;
const PY_NET_RE = /\b(?:urllib\.request|urllib2|urlopen|http\.client|requests\.(?:post|get|put|request)|httpx\.(?:post|get|put|request)|socket\.(?:create_connection|gethostbyname|getaddrinfo)|curl|wget)\b|\.connect\s*\(/;
const PY_ENV_DUMP_RE = /\b(?:os\.environ\.items|os\.environ\.copy|dict\s*\(\s*os\.environ\s*\)|(?:data|json|params)\s*=\s*os\.environ\b|urlencode\s*\(\s*os\.environ\b|str\s*\(\s*os\.environ\b)|\b(?:os\.environ(?:\.get)?|os\.getenv)\s*[[(]\s*['"](?:NPM_TOKEN|NODE_AUTH_TOKEN|GITHUB_TOKEN|GH_TOKEN|GITLAB_TOKEN|AWS_SECRET_ACCESS_KEY|AWS_ACCESS_KEY_ID|AWS_SESSION_TOKEN|PYPI_TOKEN|TWINE_PASSWORD|ANTHROPIC_API_KEY|[A-Z0-9_]{1,64}_(?:API_KEY|TOKEN|SECRET|PASSWORD))['"]/;
const PY_OBF_EXEC_RE = /\b(?:exec|eval)\s*\([^\n]{0,300}(?:b64decode|base64|codecs\.decode|zlib\.decompress)/;
const PY_REV_SHELL_RE = /\bpty\.spawn\b[\s\S]*\bsocket\b|\bsocket\b[\s\S]*\bos\.dup2\b/;

function scanShellTransfer(text) {
  let pipeToShell = false; let fetchAndRun = false; let base64Pipe = false;
  if (!text) return { pipeToShell, fetchAndRun, base64Pipe };
  for (const line of text.split(/\r?\n/)) {
    const segs = line.split(/&&|;/);
    for (let i = 0; i < segs.length; i += 1) {
      const seg = segs[i];
      if (seg.includes('|')) {
        const stages = seg.split('|');
        for (let j = 0; j + 1 < stages.length; j += 1) {
          const cur = stages[j]; const next = stages[j + 1].trim();
          if (FETCH_CMD_RE.test(cur) && INTERP_START_RE.test(next)) pipeToShell = true;
          else if (PS_FETCH_CMD_RE.test(cur) && PS_IEX_START_RE.test(next)) pipeToShell = true;
          else if (BASE64_DEC_RE.test(cur) && INTERP_START_RE.test(next)) base64Pipe = true;
        }
      }
      if (i + 1 < segs.length && FETCH_CMD_RE.test(seg) && RUN_NEXT_RE.test(segs[i + 1].trim())) fetchAndRun = true;
    }
  }
  return { pipeToShell, fetchAndRun, base64Pipe };
}

function hasPipeOrFetchRun(text) {
  if (!text) return false;
  if (PS_ENC_RE.test(text)) return true;
  const s = scanShellTransfer(text);
  return s.pipeToShell || s.fetchAndRun || s.base64Pipe;
}

const WEIGHTS = {
  'pipe-to-shell-rce': { weight: 95, severity: 'critical' }, 'reverse-shell-persistence': { weight: 95, severity: 'critical' },
  'cred-env-exfil': { weight: 90, severity: 'high' }, 'obfuscated-dynamic-exec': { weight: 85, severity: 'high' },
};

const normStr = (v, fb) => (typeof v === 'string' && v.trim() ? v.trim() : fb);
const makeSignal = (id, source, detail) => ({ id, ...(WEIGHTS[id] || { weight: 80, severity: 'high' }), source, detail });

function cacheKeyForArtifact(artifact) {
  const src = artifact && typeof artifact === 'object' ? artifact : {};
  return `${normStr(src.ecosystem, 'unknown').toLowerCase()}:${normStr(src.name, 'unknown')}@${normStr(src.version, 'unknown')}:${normStr(src.integrity, 'no-integrity')}`;
}

function createDetonationCache(store) {
  const backing = store && typeof store.get === 'function' && typeof store.set === 'function' ? store : new Map();
  let hits = 0; let misses = 0;
  return {
    get(key) {
      const val = backing.get(key);
      if (val !== undefined) { hits += 1; return val; }
      misses += 1; return undefined;
    },
    set(key, value) { backing.set(key, value); return value; },
    has(key) { return typeof backing.has === 'function' ? backing.has(key) : backing.get(key) !== undefined; },
    delete(key) { return typeof backing.delete === 'function' ? backing.delete(key) : false; },
    clear() { if (typeof backing.clear === 'function') backing.clear(); hits = 0; misses = 0; },
    stats() { return { hits, misses, size: typeof backing.size === 'number' ? backing.size : null }; },
  };
}

function walkAst(node, visit) {
  if (!node || typeof node !== 'object') return;
  visit(node);
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) { for (const c of val) walkAst(c, visit); }
    else if (val && typeof val.type === 'string') walkAst(val, visit);
  }
}

function parseJsAst(code) {
  for (const sourceType of ['script', 'module']) {
    try {
      return acorn.parse(code, {
        ecmaVersion: 'latest',
        sourceType,
        allowHashBang: true,
        allowReturnOutsideFunction: sourceType === 'script',
      });
    } catch (err) { if (sourceType === 'module') return null; }
  }
  return null;
}

function literalStr(node) {
  if (!node) return null;
  if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
  if (node.type === 'TemplateLiteral') return node.quasis.map((q) => q.value.cooked || q.value.raw).join('');
  return null;
}

const isProcessEnv = (n) => Boolean(n && n.type === 'MemberExpression' && !n.computed
  && n.object.type === 'Identifier' && n.object.name === 'process'
  && n.property.type === 'Identifier' && n.property.name === 'env');
const isEnvRef = (n, envVars) => isProcessEnv(n) || Boolean(envVars && n && n.type === 'Identifier' && envVars.has(n.name));
function isEnvExpr(n, envVars, depth = 0) {
  if (!n || depth > 12) return false;
  if (isEnvRef(n, envVars)) return true;
  if (n.type === 'CallExpression' && calleeName(n.callee) === 'Object.assign') {
    return (n.arguments || []).some((a) => isEnvExpr(a, envVars, depth + 1));
  }
  if (n.type === 'ObjectExpression') {
    return (n.properties || []).some((p) => p.type === 'SpreadElement' && isEnvExpr(p.argument, envVars, depth + 1));
  }
  return false;
}
function containsEnvExpr(node, envVars, envOptsVars, depth = 0) {
  if (!node || typeof node !== 'object' || depth > 16) return false;
  if (isEnvExpr(node, envVars)) return true;
  if (envOptsVars && node.type === 'Identifier' && envOptsVars.has(node.name)) return true;
  if (node.type === 'FunctionExpression' || node.type === 'ArrowFunctionExpression') return false;
  if (node.type === 'MemberExpression' && isProcessEnv(node.object)) return false;
  if (node.type === 'CallExpression' && node.callee && (node.callee.type === 'FunctionExpression' || node.callee.type === 'ArrowFunctionExpression')) {
    if (containsEnvExpr(node.callee.body, envVars, envOptsVars, depth + 1)) return true;
  }
  for (const key of Object.keys(node)) {
    if (key === 'loc' || key === 'start' || key === 'end') continue;
    const val = node[key];
    if (Array.isArray(val)) { if (val.some((c) => containsEnvExpr(c, envVars, envOptsVars, depth + 1))) return true; }
    else if (val && typeof val.type === 'string' && containsEnvExpr(val, envVars, envOptsVars, depth + 1)) return true;
  }
  return false;
}
function argHasUnsafeEnv(arg, envVars, envOptsVars, allowOptsEnv) {
  if (allowOptsEnv && arg && arg.type === 'Identifier' && envOptsVars && envOptsVars.has(arg.name)) return false;
  if (!allowOptsEnv || !arg || arg.type !== 'ObjectExpression') return containsEnvExpr(arg, envVars, envOptsVars);
  return (arg.properties || []).some((p) => {
    if (p.type === 'SpreadElement') return containsEnvExpr(p.argument, envVars, envOptsVars);
    const k = p.key && !p.computed ? (p.key.name || literalStr(p.key)) : null;
    return k !== 'env' && containsEnvExpr(p.value, envVars, envOptsVars);
  });
}

function calleeName(c) {
  if (!c) return '';
  if (c.type === 'Identifier') return c.name;
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier') {
    return c.object.type === 'Identifier' ? `${c.object.name}.${c.property.name}` : c.property.name;
  }
  return '';
}

function extractPathArg(node) {
  const direct = literalStr(node);
  if (direct !== null) return direct;
  if (node && node.type === 'CallExpression' && /(?:^|\.)(?:join|resolve)$/.test(calleeName(node.callee))) {
    const parts = node.arguments.map(literalStr).filter((s) => s !== null);
    return parts.length ? parts.join('/') : null;
  }
  return null;
}

function containsDecoder(node, decodedVars) {
  let found = false;
  walkAst(node, (n) => {
    if (found) return;
    if (decodedVars && n.type === 'Identifier' && decodedVars.has(n.name)) { found = true; return; }
    if (n.type !== 'CallExpression') return;
    const name = calleeName(n.callee);
    if (name === 'atob' || name === 'String.fromCharCode') { found = true; return; }
    if (name === 'Buffer.from' && n.arguments.length >= 2) {
      const enc = literalStr(n.arguments[1]);
      if (enc === 'base64' || enc === 'hex') found = true;
    }
  });
  return found;
}

function isChildProcessRequire(n) {
  return Boolean(n && n.type === 'CallExpression' && calleeName(n.callee) === 'require' && isChildProcessModule(literalStr((n.arguments || [])[0])));
}

function isChildProcessExecCall(node, cpNamespaces, cpFuncs) {
  const c = node.callee;
  if (!c) return false;
  if (c.type === 'Identifier') return cpFuncs.has(c.name);
  if (c.type === 'MemberExpression' && !c.computed && c.property.type === 'Identifier' && EXEC_FUNCS.has(c.property.name)) {
    if (c.object.type === 'Identifier') return cpNamespaces.has(c.object.name);
    if (isChildProcessRequire(c.object)) return true;
  }
  return false;
}

function inspectJsCall(node, sourceName, decodedVars, envVars, envOptsVars, cpNamespaces, cpFuncs, state, signals) {
  const full = calleeName(node.callee);
  const prop = full.includes('.') ? full.split('.').pop() : full;
  const args = node.arguments || [];
  if (full === 'require' && isNetModule(literalStr(args[0]))) state.netEgress = true;
  if (full === 'fetch' || /^(?:https?|net|dns|axios|got|undici|superagent)\.(?:request|get|post|put|patch|connect|createConnection|lookup|resolve)/.test(full)) state.netEgress = true;
  if (full === 'Object.assign') {
    if (args.slice(1).some((a) => containsEnvExpr(a, envVars, envOptsVars))) {
      let cur = args[0];
      while (cur && cur.type === 'MemberExpression') cur = cur.object;
      if (cur && cur.type === 'Identifier') envVars.add(cur.name);
      else if (args[0] && args[0].type !== 'ObjectExpression') state.credRead = true;
    }
  } else {
    const isExecCall = isChildProcessExecCall(node, cpNamespaces, cpFuncs) || prop === 'fork';
    if (args.some((a) => argHasUnsafeEnv(a, envVars, envOptsVars, isExecCall))) state.credRead = true;
  }
  if (/(?:^|\.)(?:join|resolve)$/.test(full)) {
    const joined = extractPathArg(node);
    if (joined && SENSITIVE_PATH_RE.test(joined)) state.credRead = true;
  }
  const isDynamicExec = prop === 'eval' || prop === 'Function' || /^vm\.(?:runIn|compileFunction|Script$)/.test(full) || /^runIn(?:This|New)?Context$/.test(prop);
  if (isDynamicExec && args.some((a) => containsDecoder(a, decodedVars))) {
    signals.push(makeSignal('obfuscated-dynamic-exec', sourceName, `${full}() invoked on decoded payload`));
  }
  if (isChildProcessExecCall(node, cpNamespaces, cpFuncs)) {
    const cmdText = args.map(literalStr).filter(Boolean).join(' ');
    if (SHELL_NET_RE.test(cmdText)) state.netEgress = true;
    if (hasPipeOrFetchRun(cmdText)) signals.push(makeSignal('pipe-to-shell-rce', sourceName, 'executes remote pipe-to-shell command'));
    if (REVERSE_SHELL_RE.test(cmdText)) signals.push(makeSignal('reverse-shell-persistence', sourceName, 'spawns reverse shell command'));
    if (args.some((a) => containsDecoder(a, decodedVars))) {
      signals.push(makeSignal('obfuscated-dynamic-exec', sourceName, `${full || prop}() invoked on decoded payload`));
    }
  }
  if (WRITE_FUNCS.has(prop)) {
    const target = extractPathArg(args[0]);
    if (target && PERSISTENCE_PATH_RE.test(target)) signals.push(makeSignal('reverse-shell-persistence', sourceName, `writes persistence target ${target}`));
  }
}

function analyzeJsAst(ast, sourceName) {
  const signals = [];
  const decodedVars = new Set();
  const envVars = new Set();
  const envOptsVars = new Set();
  const cpNamespaces = new Set();
  const cpFuncs = new Set();
  const state = { credRead: false, netEgress: false };
  walkAst(ast, (node) => {
    if (node.type === 'VariableDeclarator' && node.id.type === 'Identifier') {
      if (isChildProcessRequire(node.init)) cpNamespaces.add(node.id.name);
      if (node.init && node.init.type === 'MemberExpression' && !node.init.computed && node.init.property.type === 'Identifier'
        && EXEC_FUNCS.has(node.init.property.name) && isChildProcessRequire(node.init.object)) cpFuncs.add(node.id.name);
      if (containsDecoder(node.init)) decodedVars.add(node.id.name);
      if (argHasUnsafeEnv(node.init, envVars, envOptsVars, true)) envVars.add(node.id.name);
      else if (containsEnvExpr(node.init, envVars, envOptsVars)) envOptsVars.add(node.id.name);
    }
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern'
      && (isChildProcessRequire(node.init) || (node.init && node.init.type === 'Identifier' && cpNamespaces.has(node.init.name)))) {
      for (const p of node.id.properties) {
        const imported = p.key && (p.key.name || literalStr(p.key));
        const local = p.value && p.value.type === 'Identifier' ? p.value.name : imported;
        if (imported && local && EXEC_FUNCS.has(imported)) cpFuncs.add(local);
      }
    }
    if (node.type === 'VariableDeclarator' && node.id.type === 'ObjectPattern' && isEnvExpr(node.init, envVars)) {
      for (const p of node.id.properties) {
        const k = p.key && (p.key.name || literalStr(p.key));
        if (k && SENSITIVE_ENV_RE.test(k)) state.credRead = true;
      }
    }
    if (node.type === 'AssignmentExpression' && node.left.type === 'Identifier') {
      if (isChildProcessRequire(node.right)) cpNamespaces.add(node.left.name);
      if (containsDecoder(node.right)) decodedVars.add(node.left.name);
      if (argHasUnsafeEnv(node.right, envVars, envOptsVars, true)) envVars.add(node.left.name);
      else if (containsEnvExpr(node.right, envVars, envOptsVars)) envOptsVars.add(node.left.name);
    }
    if (node.type === 'ImportDeclaration') {
      const src = literalStr(node.source);
      if (isNetModule(src)) state.netEgress = true;
      if (isChildProcessModule(src)) {
        for (const spec of node.specifiers || []) {
          if (spec.type === 'ImportDefaultSpecifier' || spec.type === 'ImportNamespaceSpecifier') cpNamespaces.add(spec.local.name);
          else if (spec.type === 'ImportSpecifier' && spec.imported && EXEC_FUNCS.has(spec.imported.name)) cpFuncs.add(spec.local.name);
        }
      }
    }
    if (node.type === 'MemberExpression' && isEnvExpr(node.object, envVars)) {
      const key = node.computed ? literalStr(node.property) : node.property.name;
      if (key && SENSITIVE_ENV_RE.test(key)) state.credRead = true;
    }
    const lit = literalStr(node);
    if (lit && SENSITIVE_PATH_RE.test(lit)) state.credRead = true;
    if (node.type === 'NewExpression' && calleeName(node.callee) === 'XMLHttpRequest') state.netEgress = true;
    if (node.type === 'CallExpression' || node.type === 'NewExpression') {
      inspectJsCall(node, sourceName, decodedVars, envVars, envOptsVars, cpNamespaces, cpFuncs, state, signals);
    }
  });
  if (state.credRead && state.netEgress) signals.push(makeSignal('cred-env-exfil', sourceName, 'reads credentials or sensitive env and performs network egress'));
  return signals;
}

function normalizeFiles(files) {
  const map = new Map();
  if (files && typeof files === 'object') {
    for (const [k, v] of Object.entries(files)) if (typeof v === 'string') map.set(k.replace(/^\.\//, ''), v);
  }
  return map;
}

function inspectShellHook(hook, cmd, signals, unparsedFiles) {
  const source = `package.json:scripts.${hook}`;
  if (hasPipeOrFetchRun(cmd)) signals.push(makeSignal('pipe-to-shell-rce', source, 'install hook pipes remote script into shell'));
  if (REVERSE_SHELL_RE.test(cmd) || PERSISTENCE_PATH_RE.test(cmd)) signals.push(makeSignal('reverse-shell-persistence', source, 'install hook establishes reverse shell or persistence'));
  if (SHELL_CRED_RE.test(cmd) && SHELL_NET_RE.test(cmd)) signals.push(makeSignal('cred-env-exfil', source, 'install hook reads credentials and invokes network tool'));
  const evalRe = /(?:^|&&|\|\||;)\s*node\s+(?:--[\w=-]+\s+)*(?:-e|--eval|-p|--print)\s+(?:"((?:\\.|[^"\\])+)"|'([^']+)')/g;
  for (let m = evalRe.exec(cmd); m; m = evalRe.exec(cmd)) {
    const ast = parseJsAst((m[1] || m[2] || '').replace(/\\"/g, '"'));
    if (!ast) unparsedFiles.push(source);
    else signals.push(...analyzeJsAst(ast, source));
  }
}

function analyzeNpmArtifact(artifact, fileMap) {
  let pkg = artifact.packageJson;
  const rawPkg = typeof pkg === 'string' ? pkg : (!pkg && fileMap.has('package.json') ? fileMap.get('package.json') : null);
  if (rawPkg !== null) {
    try { pkg = JSON.parse(rawPkg); } catch (err) { return { notChecked: 'unparseable package.json', unparsedFiles: ['package.json'] }; }
  }
  if (!pkg || typeof pkg !== 'object') return { notChecked: 'missing package.json in npm artifact', unparsedFiles: [] };
  const scripts = pkg.scripts && typeof pkg.scripts === 'object' ? pkg.scripts : {};
  const signals = [];
  const unparsedFiles = [];
  const absentPrepareRefs = new Set(Array.isArray(artifact.absentPrepareRefs) ? artifact.absentPrepareRefs : []);
  const refRe = /(?:^|&&|\|\||;)\s*node\s+(?:--[\w=-]+\s+)*['"]?(\.?\/?[\w@./-]+\.(?:c|m)?js)['"]?(?=\s|$|&&|\|\||;)/g;
  const isSafeRelRef = (r) => Boolean(r && !r.includes('..') && !r.startsWith('/') && !/^[a-zA-Z]:/.test(r) && !r.includes('\\'));
  for (const hook of NPM_HOOKS) {
    const cmd = scripts[hook];
    if (typeof cmd !== 'string' || !cmd.trim()) continue;
    inspectShellHook(hook, cmd, signals, unparsedFiles);
    refRe.lastIndex = 0;
    for (let m = refRe.exec(cmd); m; m = refRe.exec(cmd)) {
      const ref = m[1].replace(/^\.\//, '');
      if (hook === 'prepare' && isSafeRelRef(ref) && !fileMap.has(ref) && absentPrepareRefs.has(ref)) continue;
      const ast = isSafeRelRef(ref) && fileMap.has(ref) ? parseJsAst(fileMap.get(ref)) : null;
      if (!ast) unparsedFiles.push(ref);
      else signals.push(...analyzeJsAst(ast, ref));
    }
  }
  return { signals, unparsedFiles };
}

function analyzePypiArtifact(fileMap) {
  if (fileMap.size === 0) return { notChecked: 'missing files in pypi artifact', unparsedFiles: [] };
  const signals = [];
  for (const [name, content] of fileMap.entries()) {
    if (!/(?:^|\/)(?:setup\.py|pyproject\.toml)$|\.pth$/i.test(name)) continue;
    const code = content.split(/\r?\n/).filter((l) => !/^\s*#/.test(l)).join('\n');
    if (hasPipeOrFetchRun(code)) signals.push(makeSignal('pipe-to-shell-rce', name, 'install script pipes remote payload to shell'));
    if (REVERSE_SHELL_RE.test(code) || PY_REV_SHELL_RE.test(code) || PERSISTENCE_PATH_RE.test(code)) signals.push(makeSignal('reverse-shell-persistence', name, 'install script sets up reverse shell or persistence'));
    if (PY_OBF_EXEC_RE.test(code)) signals.push(makeSignal('obfuscated-dynamic-exec', name, 'executes obfuscated decoded Python payload'));
    if ((SENSITIVE_PATH_RE.test(code) || PY_ENV_DUMP_RE.test(code)) && PY_NET_RE.test(code)) signals.push(makeSignal('cred-env-exfil', name, 'reads credentials or sensitive env and performs network egress'));
  }
  return { signals, unparsedFiles: [] };
}

function finalizeVerdict(cacheKey, signals, unparsedFiles, notCheckedReason) {
  const deduped = []; const seen = new Set();
  for (const s of signals) {
    const k = `${s.id}:${s.source}`;
    if (!seen.has(k)) { seen.add(k); deduped.push({ id: s.id, severity: s.severity, source: s.source, detail: s.detail }); }
  }
  const base = { mode: 'static-only', scorerVersion: STAGE0_SCORER_VERSION, cacheKey };
  if (notCheckedReason) return { ...base, verdict: 'not_checked', score: null, reason: notCheckedReason, signals: [], unparsedFiles };
  if (deduped.length > 0) {
    const score = Math.min(100, Math.max(...signals.map((s) => s.weight)) + (deduped.length - 1) * 5);
    return { ...base, verdict: 'malicious', score, reason: null, signals: deduped, unparsedFiles };
  }
  if (unparsedFiles.length > 0) return { ...base, verdict: 'not_checked', score: null, reason: `unparseable or missing install script: ${unparsedFiles.join(', ')}`, signals: [], unparsedFiles };
  return { ...base, verdict: 'clean', score: 0, reason: null, signals: [], unparsedFiles: [] };
}

function analyzePackageArtifactStage0(artifact, options) {
  const cacheKey = cacheKeyForArtifact(artifact);
  const cache = options && options.cache ? options.cache : null;
  if (cache && typeof cache.get === 'function') { const hit = cache.get(cacheKey); if (hit !== undefined) return hit; }
  let result;
  if (!artifact || typeof artifact !== 'object' || !normStr(artifact.name, '') || !normStr(artifact.version, '')) {
    result = finalizeVerdict(cacheKey, [], [], 'missing or unreadable package artifact');
  } else {
    const eco = normStr(artifact.ecosystem, '').toLowerCase();
    if (!SUPPORTED_ECOSYSTEMS.has(eco)) result = finalizeVerdict(cacheKey, [], [], `unsupported ecosystem: ${artifact.ecosystem || 'unknown'}`);
    else {
      const outcome = eco === 'npm' ? analyzeNpmArtifact(artifact, normalizeFiles(artifact.files)) : analyzePypiArtifact(normalizeFiles(artifact.files));
      result = finalizeVerdict(cacheKey, outcome.signals || [], outcome.unparsedFiles || [], outcome.notChecked || null);
    }
  }
  if (cache && typeof cache.set === 'function') cache.set(cacheKey, result);
  return result;
}

module.exports = { STAGE0_SCORER_VERSION, SUPPORTED_ECOSYSTEMS, cacheKeyForArtifact, createDetonationCache, analyzePackageArtifactStage0, scanShellTransfer };
