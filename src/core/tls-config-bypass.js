'use strict';

/**
 * Config and shell TLS-bypass helpers (`tls-security:config-bypass`).
 * Detects env-var disables, `curl -k`/`--insecure`, `wget --no-check-certificate`,
 * and `git http.sslVerify=false` while keeping loopback-only healthchecks quiet.
 */

const path = require('path');
const { isShellScript } = require('./shell-files');
const { stripShellLiterals } = require('./source-strip');

const CONFIG_ENV_RULES = [
  {
    name: 'NODE_TLS_REJECT_UNAUTHORIZED',
    bad: /^0$/,
    re: /(?:^|[\s"'\-,;=])NODE_TLS_REJECT_UNAUTHORIZED["']?(?:\s*=\s*|\s*:\s*)(["']?)([^\s"';,]*)\1/,
    dockerRe: /(?:^|[\s"'\-,;=])NODE_TLS_REJECT_UNAUTHORIZED["']?(?:\s*=\s*|\s+)(["']?)([^\s"';,]*)\1/,
  },
  {
    name: 'PYTHONHTTPSVERIFY',
    bad: /^0$/,
    re: /(?:^|[\s"'\-,;=])PYTHONHTTPSVERIFY["']?(?:\s*=\s*|\s*:\s*)(["']?)([^\s"';,]*)\1/,
    dockerRe: /(?:^|[\s"'\-,;=])PYTHONHTTPSVERIFY["']?(?:\s*=\s*|\s+)(["']?)([^\s"';,]*)\1/,
  },
  {
    name: 'GIT_SSL_NO_VERIFY',
    bad: /^(?!$)/,
    re: /(?:^|[\s"'\-,;=])GIT_SSL_NO_VERIFY["']?(?:\s*=\s*|\s*:\s*)(["']?)([^\s"';,]*)\1/,
    dockerRe: /(?:^|[\s"'\-,;=])GIT_SSL_NO_VERIFY["']?(?:\s*=\s*|\s+)(["']?)([^\s"';,]*)\1/,
  },
];

const CONFIG_CLI_RULES = [
  { re: /\bcurl\b[^|;&\n]*?\s(?:--insecure\b|-[A-Za-z]*k[A-Za-z]*(?=\s|$))/, what: '`curl -k` / `--insecure`', loopbackOk: true },
  { re: /\bwget\b[^|;&\n]*?\s--no-check-certificate\b/, what: '`wget --no-check-certificate`', loopbackOk: true },
  { re: /\bgit\b[^|;&\n]*?\bhttp\.sslVerify(?:\s*=\s*|\s+)["']?(?:false|0|no|off)\b/i, what: '`git ... http.sslVerify=false`' },
];

const LOOPBACK_HOST_RE = /^(?:localhost|127\.0\.0\.1|\[::1\]|0\.0\.0\.0)(?::(?:\d+|\$\{?[A-Za-z_]\w*\}?))?(?:[/?#]|$)/i;
const SHELL_SEP_RE = /&&|\|\||[;|]|(?<![<>])&(?![>&])/g;
const CURL_SHORT_ARG_RE = /^-[sSkfLiIvqO]*[HxXdowuAebcmFTtP]$/;
const WGET_SHORT_ARG_RE = /^-[qncdmbfFxH]*[oOaAitTeuwPQRIXDlU]$/;
const LONG_ARG_OPTS = new Set([
  '--header', '--proxy', '--request', '--data', '--data-raw', '--data-binary', '--data-urlencode',
  '--output', '--write-out', '--user', '--user-agent', '--referer', '--cookie', '--cookie-jar',
  '--form', '--max-time', '--connect-timeout', '--retry', '--retry-delay', '--retry-max-time',
  '--cacert', '--cert', '--key', '--output-document', '--output-file', '--timeout', '--tries',
  '--wait', '--directory-prefix', '--post-data',
]);

function stripHash(line) {
  let inStr = null;
  for (let j = 0; j < line.length; j += 1) {
    const ch = line[j];
    if (inStr) {
      if (ch === '\\') { j += 1; continue; }
      if (ch === inStr) inStr = null;
      continue;
    }
    if (ch === '"' || ch === "'") { inStr = ch; continue; }
    if (ch === '#') return line.slice(0, j);
  }
  return line;
}

function splitShellSegments(code, live) {
  const segs = [];
  let start = 0;
  let m;
  SHELL_SEP_RE.lastIndex = 0;
  while ((m = SHELL_SEP_RE.exec(live)) !== null) {
    segs.push({ raw: code.slice(start, m.index), live: live.slice(start, m.index) });
    start = m.index + m[0].length;
  }
  segs.push({ raw: code.slice(start), live: live.slice(start) });
  return segs;
}

function shellTokens(s) {
  const out = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && /[\s()]/.test(s[i])) i += 1;
    if (i >= s.length) break;
    let tok = '';
    while (i < s.length && !/[\s()]/.test(s[i])) {
      const ch = s[i];
      if (ch === "'" || ch === '"') {
        i += 1;
        while (i < s.length && s[i] !== ch) {
          if (ch === '"' && s[i] === '\\' && i + 1 < s.length) i += 1;
          tok += s[i];
          i += 1;
        }
        if (i < s.length) i += 1;
      } else if (ch === '\\' && i + 1 < s.length) {
        tok += s[i + 1];
        i += 2;
      } else {
        tok += ch;
        i += 1;
      }
    }
    out.push(tok);
  }
  return out;
}

function targetsLoopbackOnly(seg) {
  if (/\$\(|`/.test(seg)) return false;
  const toks = shellTokens(seg);
  const cmdIdx = toks.findIndex((t) => /(?:^|\/)(?:curl|wget)$/.test(t));
  if (cmdIdx === -1) return false;
  const shortArgRe = toks[cmdIdx].endsWith('wget') ? WGET_SHORT_ARG_RE : CURL_SHORT_ARG_RE;
  const targets = [];
  let positionalOnly = false;
  for (let i = cmdIdx + 1; i < toks.length; i += 1) {
    const t = toks[i];
    if (!positionalOnly) {
      if (t === '--') { positionalOnly = true; continue; }
      if (/^\d*(?:>>?|<<?|&>>?)$/.test(t)) { i += 1; continue; }
      if (/^(?:\d*[<>]|&>)/.test(t)) continue;
      if (t === '--url') { if (i + 1 < toks.length) targets.push(toks[++i]); continue; }
      if (t.startsWith('--url=')) { targets.push(t.slice(6)); continue; }
      if (shortArgRe.test(t) || LONG_ARG_OPTS.has(t)) { i += 1; continue; }
      if (t.startsWith('-')) continue;
    }
    targets.push(t);
  }
  return targets.length > 0 && targets.every((t) => {
    const m = /^https?:\/\/(.+)$/i.exec(t);
    return Boolean(m && LOOPBACK_HOST_RE.test(m[1]));
  });
}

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

/** Findings on one configuration line: [{ id, message }]. `code` has its comment removed. */
function configLineHits(code, kind) {
  const hits = [];
  const command = kind === 'shell' || kind === 'yaml' || (kind === 'dockerfile' && /^\s*(?:RUN|CMD|ENTRYPOINT)\b/i.test(code));
  // Quoted prose (`echo "export X=0"`, `description: "avoid curl -k"`) is not a command.
  const live = command ? stripShellLiterals(code) : code;
  const assignmentsLive = kind === 'shell' || (kind === 'dockerfile' && command) ? live : code;
  for (const { name, bad, re, dockerRe } of CONFIG_ENV_RULES) {
    if (!assignmentsLive.includes(name)) continue;
    const m = (kind === 'dockerfile' ? dockerRe : re).exec(code);
    const value = m ? m[2] : null;
    if (value !== null && bad.test(value)) {
      hits.push({ id: 'config-bypass', message: `\`${name}=${value}\` in a ${kind} file disables TLS certificate validation for every process that inherits it. MITM risk.` });
    }
  }
  if (!command) return hits;
  const segs = splitShellSegments(code, live);
  for (const { re, what, loopbackOk } of CONFIG_CLI_RULES) {
    const matched = segs.filter((s) => re.test(s.live));
    if (matched.length > 0 && !(loopbackOk && matched.every((s) => targetsLoopbackOnly(s.raw)))) {
      hits.push({ id: 'config-bypass', message: `${what} turns TLS certificate validation off for that command. MITM risk.` });
    }
  }
  return hits;
}

module.exports = { stripHash, configKind, configLineHits };
