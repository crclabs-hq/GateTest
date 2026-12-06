/**
 * TLS / Certificate-Validation-Bypass Detector Module.
 *
 * Catches TLS validation disables across JS/TS, Python, and config/shell files:
 *   JS/TS: `rejectUnauthorized: false`, `NODE_TLS_REJECT_UNAUTHORIZED = "0"`,
 *          `strictSSL: false`, `insecure: true` (AST prover + masked-line fallback).
 *   Python: `verify=False` / `verify_ssl=False` / `ssl=False`,
 *           `ssl._create_unverified_context()`, `.check_hostname = False`,
 *           `ssl.CERT_NONE` / `cert_reqs='CERT_NONE'`, `urllib3.disable_warnings`.
 *   Config/shell (`tls-security:config-bypass`): env bypasses, `curl -k`,
 *           `wget --no-check-certificate`, `git -c http.sslVerify=false`.
 *
 * Suppressions: `// tls-ok` / `# tls-ok` on same or preceding line.
 * Test/spec/fixture/benchmark paths downgrade error -> warning, warning -> info
 * via the shared `_isTestPath` (`src/core/test-paths.js`). `examples/` stays live.
 */

const BaseModule = require('./base-module');
const { marker } = require('../core/inline-markers');
const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const { isShellScript } = require('../core/shell-files');
const { stripLineLiterals, stripPythonStringsAndComments } = require('../core/source-strip');
const { analyzeJsTlsBypasses } = require('../core/ast-tls-bypass');

const JS_EXTS = new Set([
  '.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
]);
const PY_EXTS = new Set(['.py']);


const SUPPRESS_RE = marker('tls-ok', /\btls-ok\b/);

// JS/TS patterns matched on masked lines (strings/comments/regex blanked).
const JS_REJECT_UNAUTHORIZED_RE = /\brejectUnauthorized\s*:\s*false\b/;
// Require `process.env.` / `process.env[...]` prefix; match shape on masked line, confirm `"0"` on raw line.
const JS_NODE_TLS_ENV_SHAPE_RE =
  /process\.env\s*(?:\.\s*NODE_TLS_REJECT_UNAUTHORIZED|\[\s*['"] *['"]\s*\])\s*=/;
const JS_NODE_TLS_ENV_RE =
  /process\.env\s*(?:\.\s*NODE_TLS_REJECT_UNAUTHORIZED|\[\s*['"]NODE_TLS_REJECT_UNAUTHORIZED['"]\s*\])\s*=\s*['"]?0['"]?/y;
const JS_STRICT_SSL_RE = /\bstrictSSL\s*:\s*false\b/;
const JS_INSECURE_RE = /\binsecure\s*:\s*true\b/;

const JS_ENV_BYPASS_RULE = {
  id: 'js-env-bypass',
  message: '`NODE_TLS_REJECT_UNAUTHORIZED = "0"` globally disables TLS validation for the entire Node process. Every outbound HTTPS call becomes vulnerable to MITM.',
};
const JS_RULES = [
  { re: JS_REJECT_UNAUTHORIZED_RE, id: 'js-reject-unauthorized', message: '`rejectUnauthorized: false` disables TLS cert validation — every cert, including attacker-issued ones, is trusted. MITM risk.' },
  { re: JS_STRICT_SSL_RE, id: 'js-strict-ssl', message: '`strictSSL: false` disables TLS cert validation in the `request` / `superagent` / `got` family.' },
  { re: JS_INSECURE_RE, id: 'js-insecure-flag', message: '`insecure: true` disables TLS validation in several HTTP-client configurations.' },
];

// issue #657: raw TLS handshake probe (`tls.connect({ rejectUnauthorized: false })`)
// is exempted only when BOTH the enclosing call is `(tls.)?connect(` AND the same
// file grades the handshake (`socket.authorized` / `.getPeerCertificate(` /
// `authorizationError`), checked on masked text so docstrings cannot forge it.
const TLS_CONNECT_CALLEE_RE = /(?:^|\.)connect$/;
const TLS_PROBE_INSPECTION_RE = /\bsocket\s*\.\s*authorized\b|\.\s*getPeerCertificate\s*\(|\bauthorizationError\b/;

/** Walk backward from (lineIdx, col) in maskedLines to find the enclosing call name. */
function _enclosingCallName(maskedLines, lineIdx, col) {
  let depth = 0;
  for (let line = lineIdx; line >= 0; line -= 1) {
    const text = line === lineIdx ? (maskedLines[line] || '').slice(0, col) : (maskedLines[line] || '');
    for (let p = text.length - 1; p >= 0; p -= 1) {
      const ch = text[p];
      if (ch === ')') { depth += 1; continue; }
      if (ch === '(') {
        if (depth === 0) {
          const head = text.slice(0, p);
          const m = head.match(/([A-Za-z_$][\w$]*(?:\s*\.\s*[A-Za-z_$][\w$]*)*)\s*$/);
          return m ? m[1].replace(/\s+/g, '') : null;
        }
        depth -= 1;
      }
    }
  }
  return null;
}

// Python patterns.
// `verify=False`, `verify_ssl=False`, `ssl=False` — but NOT `ssl=False`
// inside a function definition or type annotation. We require it to be
// preceded by a comma or `(` (i.e. actually an argument).
const PY_VERIFY_FALSE_RE = /[,(]\s*(verify|verify_ssl|ssl)\s*=\s*False\b/;
const PY_UNVERIFIED_CTX_RE = /\bssl\._create_unverified_context\s*\(/;
const PY_CHECK_HOSTNAME_FALSE_RE = /(?:(?:^|[^\w.\])])([\w.]+))?\.check_hostname\s*=\s*False\b/;
const PY_SERVER_CTX_RE = /\b(?:PROTOCOL_TLS_SERVER|Purpose\.CLIENT_AUTH)\b/;
const PY_SSL_CONTEXT_SUBCLASS_RE = /^class\s+[A-Za-z_]\w*\s*\((?:[^)]*[,\s])?(?:ssl\.)?SSLContext\b[^)]*\)\s*:/;
const PY_HTTP_OR_APP_CLIENT_RE = /\b(?:urllib|requests|httpx|aiohttp|HTTPSConnection|http\.client|asyncio|grpc|redis|pymongo|paramiko|wrap_socket|websockets|smtplib|imaplib|poplib|ftplib|Elasticsearch|paho|ldap|pymysql|psycopg)\b/;
// A branch condition that names the caller's TLS opt-out parameter.
const PY_INSECURE_STEM = 'insecure|no_?(?:ssl_?)?verify|skip_?(?:ssl|tls|cert|verify)|disable_?(?:ssl|tls|cert|verify)|bypass_?(?:ssl|tls|cert|verify)|self_?signed|ignore_?(?:ssl|tls|cert|verify)';
const PY_VERIFY_STEM = 'verify_?(?:ssl|tls|cert|host)|ssl_?verify|ssl_?cert_?(?:ck|check)|validate_?cert|cert_?verify|check_?hostname';
const PY_INSECURE_TERM = `\\b(?=\\w*(?:${PY_INSECURE_STEM}))\\w+`;
const PY_OPT_OUT_TERM = `(?:\\b(?=\\w*(?:${PY_INSECURE_STEM}|${PY_VERIFY_STEM}))\\w+|\\bverify)`;
const PY_OPT_OUT_COND_RE = new RegExp(`${PY_OPT_OUT_TERM}\\b|\\b(?:not\\s+server_hostname|server_hostname\\s+is\\s+None)\\b`, 'i');
const PY_INSECURE_COND_RE = new RegExp(`${PY_INSECURE_TERM}\\b`, 'i');
const PY_NEGATED_RE = new RegExp(
  `\\bnot\\s+\\(?\\s*(?:\\w+(?:\\[[^\\]]*\\])?\\.)*(?:\\w+\\s*[\\[(]\\s*['"]?)?${PY_OPT_OUT_TERM}\\b`
  + `|${PY_OPT_OUT_TERM}['"]?[\\])]?\\s*(?:(?:is|==)\\s*(?:False|None)|(?:is\\s+not|!=)\\s*True)\\b`
  + `|(?:!\\s*${PY_OPT_OUT_TERM}|!=\\s*(?:\\w+\\.)*${PY_INSECURE_TERM})\\b`
  + `|\\b(?:not\\s+server_hostname|server_hostname\\s+is\\s+None)\\b`,
  'i',
);
function pyArmIsOptOut(head, elseArm) {
  if (!PY_OPT_OUT_COND_RE.test(head)) return false;
  const negated = PY_NEGATED_RE.test(head);
  const optOutWhenTrue = PY_INSECURE_COND_RE.test(head) ? !negated : negated;
  return elseArm ? !optOutWhenTrue : optOutWhenTrue;
}
function pyIndentOf(line) {
  return (line || '').match(/^\s*/)[0].replace(/\t/g, '    ').length;
}

function pyIsServerContext(lines, i, receiver) {
  if (!receiver) return false;
  const esc = receiver.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const assignRe = new RegExp(`(?:^|[^\\w.])${esc}\\s*=(?!=)`);
  const curInd = pyIndentOf(lines[i]);
  for (let j = i - 1; j >= Math.max(0, i - 25); j -= 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndentOf(lines[j]);
    if (ind < curInd && /^(?:async\s+)?(?:def|class)\b/.test(t)) break;
    if (assignRe.test(t)) return PY_SERVER_CTX_RE.test(t);
  }
  return false;
}

function pyIsCertInspectionProbe(lines, i) {
  const curInd = pyIndentOf(lines[i]);
  let start = 0;
  let defInd = -1;
  for (let j = i - 1; j >= 0; j -= 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndentOf(lines[j]);
    if (ind < curInd && /^(?:async\s+)?def\b/.test(t)) { start = j; defInd = ind; break; }
  }
  let end = lines.length;
  if (defInd >= 0) {
    for (let j = i + 1; j < lines.length; j += 1) {
      const t = lines[j].trim();
      if (!t || t.startsWith('#')) continue;
      if (pyIndentOf(lines[j]) <= defInd) { end = j; break; }
    }
  } else if (lines.length > 60) {
    return false;
  }
  const body = lines.slice(start, end).join('\n');
  const hasClientImport = lines.some((l) => /^\s*(?:import|from)\b/.test(l) && PY_HTTP_OR_APP_CLIENT_RE.test(l));
  return /\.getpeercert\s*\(/.test(body) && !hasClientImport && !PY_HTTP_OR_APP_CLIENT_RE.test(body);
}

function pyIsSslContextWrapperInit(lines, i, receiver) {
  if (receiver !== 'self') return false;
  const curInd = pyIndentOf(lines[i]);
  let initIdx = -1;
  let initInd = -1;
  for (let j = i - 1; j >= 0; j -= 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndentOf(lines[j]);
    if (ind < curInd && /^def\s+__init__\s*\(/.test(t)) { initIdx = j; initInd = ind; break; }
    if (ind < curInd && /^(?:async\s+)?(?:def|class)\b/.test(t)) return false;
  }
  if (initIdx === -1) return false;
  let isCtxClass = false;
  for (let j = initIdx - 1; j >= 0; j -= 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    const ind = pyIndentOf(lines[j]);
    if (ind < initInd && /^class\s+[A-Za-z_]\w*/.test(t)) {
      isCtxClass = PY_SSL_CONTEXT_SUBCLASS_RE.test(t);
      break;
    }
  }
  if (!isCtxClass) return false;
  for (let j = initIdx + 1; j < lines.length; j += 1) {
    const t = lines[j].trim();
    if (!t || t.startsWith('#')) continue;
    if (pyIndentOf(lines[j]) <= initInd) break;
    if (/\b(?:wrap_socket|connect|urlopen|ClientSession)\b/.test(t)) return false;
  }
  return true;
}
const PY_DISABLE_WARNINGS_RE =
  /\burllib3\.disable_warnings\s*\([^)]*InsecureRequestWarning/;

// Configuration and shell files (`tls-security:config-bypass`). Comments and test paths stay quiet.
const CONFIG_ENV_RULES = [
  { name: 'NODE_TLS_REJECT_UNAUTHORIZED', bad: /^0$/ },
  { name: 'PYTHONHTTPSVERIFY', bad: /^0$/ },
  { name: 'GIT_SSL_NO_VERIFY', bad: /^(?!$)/ }, // git: set to any value disables verification
];
const CONFIG_CLI_RULES = [
  { re: /\bcurl\b[^|;&\n]*?\s(?:--insecure\b|-[A-Za-z]*k[A-Za-z]*(?=\s|$))/, what: '`curl -k` / `--insecure`' },
  { re: /\bwget\b[^|;&\n]*?\s--no-check-certificate\b/, what: '`wget --no-check-certificate`' },
  { re: /\bgit\b[^|;&\n]*?\bhttp\.sslVerify(?:\s*=\s*|\s+)["']?(?:false|0|no|off)\b/i, what: '`git ... http.sslVerify=false`' },
];

/** Which kind of configuration file is this, or null? Shell is decided by the engine's one shell predicate. */
function configKind(abs, rel) {
  const base = path.basename(rel).toLowerCase();
  const ext = path.extname(base);
  if (base === '.env' || base.startsWith('.env.') || ext === '.env') return 'env';
  if (/^(?:docker|container)file(?:[-_.].*)?$/.test(base) || ext === '.dockerfile') return 'dockerfile';
  if (ext === '.yml' || ext === '.yaml') return 'yaml';
  if (ext === '.service') return 'systemd';
  return isShellScript(abs, rel) ? 'shell' : null;
}

/** The value assigned to `name` on a configuration line (shell/env `NAME=v`, yaml `NAME: v`, Dockerfile `ENV NAME v`), or null. */
function assignedValue(code, name, kind) {
  const sep = kind === 'dockerfile' ? '(?:\\s*=\\s*|\\s+)' : '(?:\\s*=\\s*|\\s*:\\s*)';
  const m = new RegExp(`(?:^|[\\s"'\\-,;=])${name}["']?${sep}(["']?)([^\\s"';,]*)\\1`).exec(code);
  return m ? m[2] : null;
}

/** Findings on one configuration line: [{ id, message }]. `code` has its comment removed. */
function configLineHits(code, kind) {
  const hits = [];
  const command = kind === 'shell' || kind === 'yaml' || (kind === 'dockerfile' && /^\s*(?:RUN|CMD|ENTRYPOINT)\b/i.test(code));
  // Quoted prose (`echo "export X=0"`, `description: "avoid curl -k"`) is not a command.
  const live = command ? stripLineLiterals(code) : code;
  const assignmentsLive = kind === 'shell' || (kind === 'dockerfile' && command) ? live : code;
  for (const { name, bad } of CONFIG_ENV_RULES) {
    if (!assignmentsLive.includes(name)) continue;
    const value = assignedValue(code, name, kind);
    if (value !== null && bad.test(value)) {
      hits.push({ id: 'config-bypass', message: `\`${name}=${value}\` in a ${kind} file disables TLS certificate validation for every process that inherits it. MITM risk.` });
    }
  }
  if (!command) return hits;
  for (const { re, what } of CONFIG_CLI_RULES) {
    if (re.test(live)) hits.push({ id: 'config-bypass', message: `${what} turns TLS certificate validation off for that command. MITM risk.` });
  }
  return hits;
}

class TlsSecurityModule extends BaseModule {
  constructor() {
    super(
      'tlsSecurity',
      'TLS / cert-validation-bypass detector — catches rejectUnauthorized:false, verify=False, ssl.CERT_NONE, and NODE_TLS_REJECT_UNAUTHORIZED=0'
    );
  }

  async run(result, config) {
    if (config && config.livePage) {
      // Fetch headers/HTML never carry negotiated TLS protocol or peer cert; needs a raw socket (Doctrine §1).
      this._notChecked(result, 'this module reads source code for TLS-validation bypass patterns (rejectUnauthorized:false, verify=False, …) — inspecting a live certificate/protocol needs a raw socket connection, which the shared page fetch for this scan does not make');
      return;
    }

    if (this._isUrlOnlyScan(config)) {
      this._notChecked(result, 'this module reads source files (TLS-validation-bypass patterns), not a live URL — no project files were provided for this scan');
      return;
    }

    const projectRoot = config.projectRoot;
    const all = this._collectFiles(projectRoot, ['*'], ['.terraform']);
    const files = this._collect(projectRoot, all);
    const configs = this._collectConfigs(projectRoot, all);

    if (files.length === 0 && configs.length === 0) {
      result.addCheck('tls-security:no-files', true, {
        severity: 'info',
        message: 'No source files to scan',
      });
      return;
    }

    result.addCheck('tls-security:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length + configs.length} file(s)`,
      fileCount: files.length + configs.length,
    });

    let issues = 0;
    for (const { abs, kind } of configs) issues += this._scanConfig(repoRelative(projectRoot, abs), abs, kind, result);

    for (const abs of files) {
      const rel = repoRelative(projectRoot, abs);
      let text;
      try {
        text = fs.readFileSync(abs, 'utf-8');
      } catch {
        continue;
      }
      if (text.length > 5 * 1024 * 1024) continue;

      const ext = path.extname(abs).toLowerCase();
      if (JS_EXTS.has(ext)) {
        issues += this._scanJs(rel, text, result);
      } else if (PY_EXTS.has(ext)) {
        issues += this._scanPy(rel, text, result);
      }
    }

    result.addCheck('tls-security:summary', true, {
      severity: 'info',
      message: `${files.length + configs.length} file(s) scanned, ${issues} issue(s)`,
      fileCount: files.length + configs.length,
      issueCount: issues,
    });
  }

  // Shared walk (KI #104): skip dot-segments; `.terraform` is excluded in `_collectFiles`.
  _collect(root, all) {
    return all
      .filter((abs) => JS_EXTS.has(path.extname(abs).toLowerCase()) || PY_EXTS.has(path.extname(abs).toLowerCase()))
      .filter((abs) => !repoRelative(root, abs).split('/').some((s) => s.startsWith('.')));
  }

  // Configuration and shell files from the same walk. Test paths stay quiet.
  _collectConfigs(root, all) {
    const out = [];
    for (const abs of all) {
      const rel = repoRelative(root, abs);
      const ext = path.extname(abs).toLowerCase();
      if (JS_EXTS.has(ext) || PY_EXTS.has(ext) || this._isTestPath(rel)) continue;
      const kind = configKind(abs, rel);
      if (kind) out.push({ abs, kind });
    }
    return out;
  }

  _scanConfig(rel, abs, kind, result) {
    let text;
    try { text = fs.readFileSync(abs, 'utf-8'); } catch { return 0; }
    if (text.length > 5 * 1024 * 1024) return 0;
    const lines = text.split(/\r?\n/);
    // A template a person copies (`.env.example`) documents a setting; the live file is what ships.
    const template = /\.(?:example|sample|template|tmpl|dist)$/i.test(path.basename(rel));
    let issues = 0;
    for (let i = 0; i < lines.length; i += 1) {
      if (this._suppressed(lines, i)) continue;
      const hash = this._findUnquotedHash(lines[i]);
      const code = hash === -1 ? lines[i] : lines[i].slice(0, hash);
      for (const hit of configLineHits(code, kind)) {
        result.addCheck(`tls-security:${hit.id}:${rel}:${i + 1}`, false, {
          severity: template ? 'warning' : 'error', message: hit.message, file: rel, line: i + 1,
        });
        issues += 1;
      }
    }
    return issues;
  }

  _scanJs(rel, text, result) {
    const isTest = this._isTestPath(rel) || /(?:^|\/)(?:jest\.setup|vitest\.setup|wdio\.conf)\./i.test(rel);
    const errSev = isTest ? 'warning' : 'error';
    const lines = text.split(/\r?\n/);

    // Primary path: AST constant-propagation prover; falls back to masked-line scan if unparseable.
    const astRes = analyzeJsTlsBypasses(text, rel);
    if (astRes.ok) {
      let issues = 0;
      for (const hit of astRes.findings) {
        if (this._suppressed(lines, hit.line - 1)) continue;
        result.addCheck(`tls-security:${hit.id}:${rel}:${hit.line}`, false, {
          severity: errSev,
          message: hit.message,
          file: rel,
          line: hit.line,
        });
        issues += 1;
      }
      return issues;
    }

    const masked = this._maskedLines(text);
    // Whole-file signal 2 of the tls-probe exemption (issue #657).
    const fileInspectsHandshake = masked.some((l) => TLS_PROBE_INSPECTION_RE.test(l || ''));
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];        // raw: the `"0"` value, `tls-ok` markers
      const code = masked[i] || ''; // masked: every pattern match
      if (this._suppressed(lines, i)) continue;

      const fired = [];
      if (this._matchOnRaw(code, line, JS_NODE_TLS_ENV_SHAPE_RE, JS_NODE_TLS_ENV_RE)) fired.push(JS_ENV_BYPASS_RULE);
      for (const rule of JS_RULES) {
        const m = rule.re.exec(code);
        if (!m) continue;
        if (rule.id === 'js-reject-unauthorized' && fileInspectsHandshake) {
          const callee = _enclosingCallName(masked, i, m.index);
          if (callee && TLS_CONNECT_CALLEE_RE.test(callee)) continue; // a graded probe, not a weakened client
        }
        fired.push(rule);
      }
      for (const rule of fired) {
        result.addCheck(`tls-security:${rule.id}:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: rule.message,
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
    }
    return issues;
  }

  _inPyOptOutBranch(lines, i) {
    let cur = pyIndentOf(lines[i]);
    for (let j = i - 1; j >= 0 && cur > 0; j -= 1) {
      const l = lines[j];
      if (!l.trim() || /^\s*#/.test(l)) continue;
      const ind = pyIndentOf(l);
      if (ind >= cur) continue;
      cur = ind;
      let head = l.trim();
      let elseArm = false;
      if (/^(else|try|finally)\s*:/.test(head) || /^except\b/.test(head)) {
        if (!/^else\s*:/.test(head)) continue;
        for (let k = j - 1; k >= 0; k -= 1) {
          if (!lines[k].trim()) continue;
          if (pyIndentOf(lines[k]) === ind && /^\s*(if|elif)\b/.test(lines[k])) { head = lines[k].trim(); elseArm = true; break; }
          if (pyIndentOf(lines[k]) < ind) break;
        }
      }
      if (/^(if|elif)\b/.test(head) && pyArmIsOptOut(head, elseArm)) return true;
    }
    return false;
  }

  _scanPy(rel, text, result) {
    const isTest = this._isTestPath(rel);
    const errSev = isTest ? 'warning' : 'error';
    const warnSev = isTest ? 'info' : 'warning';
    const lines = text.split(/\r?\n/);
    // Mask Python strings, triple-quoted docstrings (including assigned ones),
    // and `#` comments with the shared lexer so literal text never fires.
    const maskedLines = stripPythonStringsAndComments(text).split(/\r?\n/);
    let issues = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const codeLine = maskedLines[i] || '';
      if (!codeLine.trim()) continue;

      if (this._suppressed(lines, i)) continue;

      if (PY_VERIFY_FALSE_RE.test(codeLine)) {
        result.addCheck(`tls-security:py-verify-false:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: '`verify=False` / `verify_ssl=False` / `ssl=False` disables TLS cert validation in requests / httpx / aiohttp. MITM risk.',
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
      if (PY_UNVERIFIED_CTX_RE.test(codeLine)) {
        result.addCheck(`tls-security:py-unverified-context:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: '`ssl._create_unverified_context()` returns a context that trusts any cert.',
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
      const chMatch = PY_CHECK_HOSTNAME_FALSE_RE.exec(codeLine);
      if (chMatch && !this._inPyOptOutBranch(lines, i) && !pyIsServerContext(lines, i, chMatch[1])
        && !pyIsCertInspectionProbe(lines, i) && !pyIsSslContextWrapperInit(lines, i, chMatch[1])) {
        result.addCheck(`tls-security:py-check-hostname-false:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: '`.check_hostname = False` disables hostname validation. An attacker\'s valid cert for a different domain will pass.',
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
      // `cert_reqs='CERT_NONE'` has a string literal value that masking blanks;
      // verify each `cert_reqs = "..."` span on the masked line and check `'CERT_NONE'`
      // at that exact offset on the raw line so trailing `#` comments never fire.
      const certNoneMatch = /\bssl\.CERT_NONE\b/.test(codeLine)
        || [...codeLine.matchAll(/\bcert_reqs\s*=\s*['"]\s*['"]/g)]
          .some((m) => /\bcert_reqs\s*=\s*['"]CERT_NONE['"]/.test(line.slice(m.index, m.index + m[0].length)));
      if (certNoneMatch && !this._inPyOptOutBranch(lines, i)) {
        result.addCheck(`tls-security:py-cert-none:${rel}:${i + 1}`, false, {
          severity: errSev,
          message: '`ssl.CERT_NONE` / `cert_reqs=\'CERT_NONE\'` disables cert validation — any cert (or no cert) is accepted.',
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
      if (PY_DISABLE_WARNINGS_RE.test(codeLine)) {
        result.addCheck(`tls-security:py-disable-warnings:${rel}:${i + 1}`, false, {
          severity: warnSev,
          message: '`urllib3.disable_warnings(InsecureRequestWarning)` silences the warning that TLS validation is off. Usually paired with `verify=False`.',
          file: rel,
          line: i + 1,
        });
        issues += 1;
      }
    }
    return issues;
  }

  _suppressed(lines, i) {
    return (lines[i] && SUPPRESS_RE.test(lines[i])) ||
      (i > 0 && lines[i - 1] && SUPPRESS_RE.test(lines[i - 1]));
  }

  _findUnquotedHash(line) {
    let inStr = null;
    for (let j = 0; j < line.length; j += 1) {
      const ch = line[j];
      if (inStr) {
        if (ch === '\\') { j += 1; continue; }
        if (ch === inStr) inStr = null;
        continue;
      }
      if (ch === '"' || ch === "'") {
        inStr = ch;
        continue;
      }
      if (ch === '#') return j;
    }
    return -1;
  }
}

module.exports = TlsSecurityModule;
