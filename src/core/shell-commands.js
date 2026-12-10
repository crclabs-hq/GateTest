/**
 * Shell command tokeniser — the ONE definition (Doctrine 4) of "what commands
 * does this script text run", used by deployContract, deployScriptValidator and
 * rollbackHonesty.
 *
 * `splitCommands` is one linear pass (a synchronous regex cannot be timed out,
 * and the variable-length lookbehinds this replaced took 21 s on a 260 KB
 * line). It tracks quotes, `$( )` nesting, comments, line continuations and the
 * separators `; && || | & ( )` newline as characters. `quotesEndAtEol` (YAML)
 * stops an apostrophe in prose swallowing the rest of the file. Each command is
 * `{ words, line, sep }`, `sep` being the separator before it.
 *
 * `unwrap` peels the wrappers a command hides behind (ssh host "cmd", sudo,
 * bash -c "cmd", docker/kubectl exec, env, timeout, nohup, git -C dir) down to
 * the leaf commands that actually run. `isInert` says whether a leaf is
 * read-only/print-only; everything else is treated as able to change state.
 */

'use strict';

const path = require('path');

// Index of the `)` that closes the `((` starting at text[open] (or the end of text).
function arithmeticEnd(text, open) {
  let depth = 0;
  for (let i = open; i < text.length; i++) {
    if (text[i] === '(') depth++;
    else if (text[i] === ')' && --depth === 0) return text[i + 1] === ')' ? i + 1 : i;
  }
  return text.length - 1;
}

// Index just past the body of a here-document that starts at `from`: the line
// that is exactly its delimiter (tab-stripped for `<<-`) ends it. `onLine` is
// called once per line consumed so the caller keeps its line count.
function skipHereDoc(text, from, doc, onLine, stats) {
  let i = from;
  while (i < text.length) {
    let end = text.indexOf('\n', i);
    if (end < 0) end = text.length;
    if (stats) stats.steps += end - i + 1;
    const lineText = text.slice(i, end).replace(/\r$/, '');
    onLine();
    i = end + 1;
    if ((doc.strip ? lineText.replace(/^\t+/, '') : lineText) === doc.tag) break;
  }
  return Math.min(i, text.length);
}

/**
 * The 0-based indexes of lines that are the BODY (and delimiter) of a
 * here-document: text, not commands, so a `;;` or an `fi` inside one opens
 * and closes nothing. Used by the line-based block index in rollbackHonesty.
 */
function hereDocLines(lines, stats) {
  const out = new Set();
  for (let i = 0; i < lines.length; i++) {
    if (stats) stats.steps++;
    // `<<` starts a here-document only where the previous character is not '<' and the next is not '<'
    // (`<<<` is a here-string).
    const m = /(?<!<)<<(?!<)(-?)\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/.exec(lines[i]);
    if (!m) continue;
    const tag = m[2] || m[3] || m[4];
    let closed = false;
    for (let j = i + 1; j < lines.length && !closed; j++) {
      if (stats) stats.steps++;
      out.add(j);
      if ((m[1] === '-' ? lines[j].replace(/^\t+/, '') : lines[j]).replace(/\r$/, '') === tag) { i = j; closed = true; }
    }
    // No terminator: the body runs to the end of the file and nothing after it can open another.
    // One forward pass; no region is ever scanned twice.
    if (!closed) break;
  }
  return out;
}

function splitCommands(text, opts = {}) {
  const commands = [];
  const modes = ['u'];
  let words = [];
  let word = null;
  let line = 1;
  let cmdLine = 1;
  let sep = '';
  const flushWord = () => { if (word !== null) { words.push(word); word = null; } };
  // `pattern`: the command ended at a `)` that closes no `(` or `$(`: a `case`
  // pattern (`fail)`, `0)`, `a|b)`), not a command.
  const flushCmd = (next, pattern) => {
    flushWord();
    if (words.length) commands.push(pattern ? { words, line: cmdLine, sep, pattern: true } : { words, line: cmdLine, sep });
    // `a|b|c)`: the alternatives before the last one were split at '|' and are patterns too.
    if (pattern && words.length) for (let k = commands.length - 1; k > 0 && commands[k].sep === '|'; k--) commands[k - 1].pattern = true;
    words = [];
    sep = next;
  };
  const begin = () => { if (word === null) { word = ''; if (words.length === 0) cmdLine = line; } };
  const add = (ch) => { begin(); word += ch; };
  const pendingDocs = []; // here-document delimiters waiting for the end of their line
  for (let i = 0; i < text.length; i++) {
    if (opts.stats) opts.stats.steps++;
    const ch = text[i];
    const mode = modes[modes.length - 1];
    const next = text[i + 1];
    if (ch === '\n') {
      line++;
      if ((mode === 'sq' || mode === 'dq') && !opts.quotesEndAtEol) { add(ch); continue; }
      if (mode === 'sq' || mode === 'dq') modes.length = 1;
      flushCmd('\n');
      for (const doc of pendingDocs.splice(0)) i = skipHereDoc(text, i + 1, doc, () => { line++; }, opts.stats) - 1;
    } else if (mode === 'sq') {
      if (ch === "'") modes.pop(); else add(ch);
    } else if (ch === '\\') {
      if (next === '\n') { line++; i++; if (mode !== 'dq') flushWord(); } else if (next !== undefined) { add(next); i++; }
    } else if (mode === 'dq') {
      if (ch === '"') modes.pop();
      else if (ch === '$' && next === '(' && text[i + 2] === '(') { const end = arithmeticEnd(text, i + 1); add(text.slice(i, end + 1)); i = end; }
      else if (ch === '$' && next === '(') { modes.push('sub'); i++; flushCmd(''); } else add(ch);
    } else if (ch === "'") { begin(); modes.push('sq'); }
    else if (ch === '"') { begin(); modes.push('dq'); }
    else if (ch === '#' && word === null) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; }
    else if (ch === '<' && next === '<' && text[i - 1] !== '<' && text[i + 2] !== '<' && opts.hereDocs !== false) {
      const m = /^<<(-?)\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>()]+))/.exec(text.slice(i, i + 200));
      if (m) { pendingDocs.push({ tag: m[2] || m[3] || m[4], strip: m[1] === '-' }); i += m[0].length - 1; flushWord(); } else add(ch);
    }
    else if (ch === ' ' || ch === '\t' || ch === '\r') flushWord();
    else if (ch === ';') {
      // `;;`, `;&`, `;;&` end a `case` arm: the next command's sep says so.
      if (next === ';') { i++; if (text[i + 1] === '&') i++; flushCmd(';;'); } else if (next === '&') { i++; flushCmd(';;'); } else flushCmd(';');
    }
    else if (ch === '|') { if (next === '|') { i++; flushCmd('||'); } else flushCmd('|'); }
    else if (ch === '&') {
      const prev = text[i - 1];
      if (next === '&') { i++; flushCmd('&&'); } else if (prev === '>' || prev === '<' || next === '>') add(ch); else flushCmd('&');
    } else if (ch === '(' && word !== null && word.endsWith('$') && next === '(') { const end = arithmeticEnd(text, i); add(text.slice(i, end + 1)); i = end; }
    else if (ch === '(' && next === '(' && word === null && words.length === 0) { const end = arithmeticEnd(text, i); add('(('); flushWord(); i = end; }
    else if (ch === '(') { flushCmd('('); modes.push('sub'); }
    else if (ch === ')') { flushCmd(')', mode !== 'sub'); if (mode === 'sub') modes.pop(); }
    else if (ch === '`') flushCmd('`');
    else add(ch);
  }
  flushCmd('');
  return commands;
}

// Structural words that may sit in front of the real command name.
const PRE_COMMAND = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', '-']);

// The command a split command runs, `{ name, raw, args }`, or null. Skips
// structural keywords, `VAR=value` assignments and a YAML `key:` / list dash.
function commandOf(cmd) {
  const w = cmd.words;
  let i = 0;
  while (i < w.length) {
    const t = w[i];
    if (PRE_COMMAND.has(t) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^[\w.-]+:$/.test(t)) i++;
    else break;
  }
  if (i >= w.length) return null;
  return { name: w[i].split('/').pop(), raw: w[i], args: w.slice(i + 1) };
}

// Leading flags dropped (`valueFlags` take the next word too); a `--` ends them.
function dropFlags(args, valueFlags) {
  let i = 0;
  while (i < args.length && args[i].startsWith('-') && args[i] !== '--') i += valueFlags.has(args[i]) ? 2 : 1;
  if (args[i] === '--') i++;
  return args.slice(i);
}

const SSH_VALUE = new Set(['-i', '-p', '-o', '-l', '-F', '-J', '-L', '-R', '-D', '-b', '-c', '-e', '-m', '-S', '-w', '-W', '-E', '-B', '-I', '-O', '-Q']);
const SUDO_VALUE = new Set(['-u', '-g', '-h', '-p', '-C', '-r', '-t', '-U', '-D']);
const EXEC_VALUE = new Set(['-u', '-w', '-e', '-c', '-n', '--user', '--workdir', '--env', '--container', '--namespace', '--context']);
const GIT_VALUE = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace']);
const PLAIN_WRAPPERS = new Set(['nohup', 'time', 'command', 'exec', 'stdbuf', 'setsid', 'xargs', 'watch', 'builtin']);
const SHELLS = /^(?:ba|z|da|k)?sh$/;

// The words of the remote/inner command after `exec` in `docker exec c cmd`,
// `docker compose exec svc cmd`, `kubectl exec pod -- cmd`; null when not an exec.
function execInner(name, args) {
  const rest = name === 'docker-compose' || (name === 'docker' && args[0] === 'compose') ? args.slice(name === 'docker' ? 1 : 0) : args;
  if (!['docker', 'podman', 'kubectl', 'oc', 'docker-compose', 'compose'].includes(name) || rest[0] !== 'exec') return null;
  const tail = rest.slice(1);
  const dd = tail.indexOf('--');
  if (dd >= 0) return tail.slice(dd + 1);
  return dropFlags(tail, EXEC_VALUE).slice(1); // the first positional is the container / pod
}

// Peel wrappers: the leaf commands `cmd` really runs, as `{ name, raw, args, line, sep }`.
function unwrap(cmd, depth = 0) {
  const c = commandOf(cmd);
  if (!c) return [];
  const { name, args } = c;
  const at = { line: cmd.line, sep: cmd.sep };
  const leaf = [{ name, raw: c.raw, args, ...at }];
  const again = (words) => (words.length > 0 && depth < 5 ? unwrap({ words, ...at }, depth + 1) : []);
  const script = (text) => splitCommands(text).flatMap((x) => unwrap({ ...x, ...at }, depth + 1));
  const innerOr = (words) => (words.length === 1 && /\s/.test(words[0]) ? script(words[0]) : again(words));
  if (name === 'sudo' || name === 'doas') return again(dropFlags(args, SUDO_VALUE));
  if (name === 'env') return again(dropFlags(args, new Set(['-u', '-C', '-S'])));
  if (name === 'nice') return again(dropFlags(args, new Set(['-n'])));
  if (name === 'timeout') return again(dropFlags(args, new Set(['-s', '-k'])).slice(1));
  if (PLAIN_WRAPPERS.has(name)) return again(dropFlags(args, new Set()));
  if (name === 'ssh') {
    const rest = dropFlags(args, SSH_VALUE);
    return rest.length > 1 ? innerOr(rest.slice(1)) : leaf;
  }
  if (SHELLS.test(name)) {
    const k = args.findIndex((a) => /^-\w*c$/.test(a));
    return k >= 0 && args[k + 1] !== undefined ? script(args[k + 1]) : leaf;
  }
  const inner = execInner(name, args);
  if (inner !== null) return inner.length > 0 ? innerOr(inner) : leaf;
  if (name === 'git') return [{ name, raw: c.raw, args: dropFlags(args, GIT_VALUE), ...at }];
  return leaf;
}

// ─── inert = read-only or print-only ─────────────────────────────────────
// A leaf command that cannot change deployed state. Everything NOT listed here
// (an unknown script, `fly deploy`, `ansible-playbook`, `rm`, a function call)
// is treated as able to change state: the rollback rule's job is to catch the
// print-only lie with high precision, not to certify rollbacks.
const INERT_NAMES = new Set([
  'echo', 'printf', 'log', 'info', 'warn', 'say', 'notice', 'logger', 'tee', 'true', 'false', ':', 'sleep', 'exit', 'return',
  'read', 'test', '[', '[[', ']', ']]', 'cd', 'pwd', 'ls', 'cat', 'head', 'tail', 'grep', 'egrep', 'fgrep', 'wc', 'date', 'sort',
  'uniq', 'cut', 'tr', 'diff', 'stat', 'file', 'du', 'df', 'ps', 'uptime', 'whoami', 'id', 'hostname', 'uname', 'which', 'type',
  'set', 'unset', 'export', 'local', 'declare', 'readonly', 'shift', 'wait', 'journalctl', 'basename', 'dirname', 'readlink',
  'realpath', 'seq', 'jq', '((', 'ping', 'traceroute', 'nslookup', 'dig', 'fi', 'done', 'esac', '}', ')', ';;', 'then', 'else', 'elif', 'do', 'if', 'while', 'until', 'for', 'case', 'in',
]);
const READONLY_SUB = {
  git: new Set(['status', 'log', 'diff', 'show', 'rev-parse', 'rev-list', 'describe', 'ls-files', 'ls-remote', 'blame', 'shortlog', 'fetch', 'cat-file', 'name-rev', 'remote', 'branch', 'tag', 'config']),
  docker: new Set(['ps', 'logs', 'inspect', 'images', 'version', 'info', 'stats', 'top', 'port', 'history']),
  podman: new Set(['ps', 'logs', 'inspect', 'images', 'version', 'info']),
  kubectl: new Set(['get', 'describe', 'logs', 'top', 'version', 'cluster-info', 'explain']),
  systemctl: new Set(['status', 'is-active', 'is-enabled', 'is-failed', 'show', 'list-units', 'list-timers', 'cat']),
  service: new Set(['status']),
};
const MUTATING_CURL = /^(?:-d|--data(?:-\w+)?|-F|--form|-T|--upload-file|--json)$|^--(?:data|form)/;

function curlIsInert(args) {
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (MUTATING_CURL.test(a) || /^-\w*[dFT]$/.test(a)) return false;
    if ((a === '-X' || a === '--request') && !/^(?:GET|HEAD)$/i.test(args[i + 1] || '')) return false;
    if (/^-X(?!GET$|HEAD$)/i.test(a) || /^--request=(?!GET$|HEAD$)/i.test(a)) return false;
  }
  return true;
}

// ─── notifications and probes ────────────────────────────────────────────
// A command that TELLS someone (a chat message, an e-mail, an alert, an issue
// comment) or probes the network does not change what is deployed. A mutating
// curl/wget is a NOTIFICATION only when its host is a KNOWN chat, alert or
// monitoring host, or a `$VAR` whose name says chat/alert unambiguously. Anything
// else is an ACTION: any other literal host, a private address, a bare
// `$DEPLOY_HOOK` / `$WEBHOOK_URL` variable, and any URL whose host or path says
// deploy, release, rollback, argo, jenkins, switch or promote (the classic
// deploy hook, an Argo CD or Jenkins job, a machine start). A truly unknown
// project command (`./deploy.sh`, `fly deploy`, `frobnicate`) is an action too.
const NOTIFY_NAME = /^(?:notify[\w-]*|slack[\w-]*|mail|mailx|sendmail|msmtp|wall|telegram-send|pagerduty[\w-]*)$/;
const CHAT_HOST = /(?:^|\.)(?:sendgrid\.(?:com|net)|mailgun\.(?:net|org|com)|postmarkapp\.com|resend\.com|twilio\.com|chat\.googleapis\.com|mattermost(?:\.[a-z.]+)?|matrix(?:\.[a-z.]+)?|statuscake\.com|slack\.com|discord(?:app)?\.com|office(?:365)?\.com|pagerduty\.com|opsgenie\.com|sentry\.io|datadoghq\.[a-z.]+|statuspage\.io|ntfy\.sh|pushover\.net|telegram\.org|zapier\.com|healthchecks\.io|hc-ping\.com|betteruptime\.com|uptimerobot\.com)$/i;
const CHAT_VARIABLE = /SLACK|DISCORD|TEAMS|PAGERDUTY|OPSGENIE|ALERT|NOTIFY|CHAT|TELEGRAM/i;
// A host whose FIRST LABEL, or a `$VAR` whose name, holds one of these as a whole
// token (split on . - _) sends telemetry, not a deploy: `metrics.example.com`,
// `$LOG_ENDPOINT` yes; `catalog.example.com`, `$BLOG_DEPLOY_URL` no. Path words
// are never matched (`/event` on a deploy API is plausible).
const TELEMETRY_TOKEN = /^(?:metrics|log|logs|event|events|analytics|pushgateway)$/i;
const ACTION_WORDS = /deploy|release|rollback|restore|revert|argo|jenkins|switch|promote/i;

function wgetMutates(args) {
  return args.some((a) => /^--(?:post|method)/.test(a));
}

function notifies(leaf) {
  const { name, args } = leaf;
  if (NOTIFY_NAME.test(name)) return true;
  if (name === 'aws') return (args[0] === 'events' && args[1] === 'put-events') || (args[0] === 'sns' && args[1] === 'publish') || (args[0] === 'ses' && /^send-/.test(args[1] || '')) || (args[0] === 'sqs' && /^send-message/.test(args[1] || ''));
  if (name === 'gcloud') return args[0] === 'pubsub' && args[1] === 'topics' && args[2] === 'publish';
  if (name === 'gh' && args[0] === 'api') return args.some((a) => /issues\/[^/\s]+\/comments/.test(a));
  if (name === 'gh') return args.includes('comment') || (/^(?:issue|pr)$/.test(args[0] || '') && /^(?:create|comment|review)$/.test(args[1] || ''));
  const mutating = (name === 'curl' && !curlIsInert(args)) || (name === 'wget' && wgetMutates(args));
  if (!mutating) return false;
  const target = positionals(name, args).map(urlTarget).find(Boolean);
  if (!target) return false;
  const u = splitUrl(target);
  const hostWithoutPort = u.host.replace(/:\d+$/, '');
  if (u.local || ACTION_WORDS.test(target)) return false;
  if (u.hostIsVariable) return CHAT_VARIABLE.test(u.host) || u.host.replace(/[${}]/g, '').split(/[_-]+/).some((t) => TELEMETRY_TOKEN.test(t));
  return CHAT_HOST.test(hostWithoutPort) || hostWithoutPort.split('.')[0].split(/[_-]+/).some((t) => TELEMETRY_TOKEN.test(t));
}

function isInert(leaf, functions) {
  const { name, args } = leaf;
  if (INERT_NAMES.has(name) || notifies(leaf)) return true;
  if (/^(?:nc|ncat|netcat)$/.test(name)) return args.some((a) => /^-\w*z\w*$/.test(a));
  if (name === 'touch') return args.filter((a) => !a.startsWith('-')).every((a) => path.posix.normalize(a).startsWith('/tmp/'));
  if (name === 'curl') return curlIsInert(args);
  if (name === 'wget') return args.includes('--spider') || (!args.some((a) => /^--(?:post|method)/.test(a)) && args.some((a) => /^-\w*O-$/.test(a)));
  if (name === 'service') return args.includes('status');
  if (name === 'kubectl' && args.includes('rollout')) return /^(?:status|history)$/.test(args[args.indexOf('rollout') + 1] || '');
  if (READONLY_SUB[name]) {
    const sub = args.find((a) => !a.startsWith('-'));
    if (name === 'git' && ['branch', 'tag', 'remote', 'config'].includes(sub)) return args.filter((a) => !a.startsWith('-')).length <= 1 || args.includes('--get');
    return sub !== undefined && READONLY_SUB[name].has(sub);
  }
  if (functions && functions.has(name) && !functions.active.has(name)) {
    functions.active.add(name);
    const calls = functions.get(name).flatMap((x) => unwrap(x));
    const inert = calls.every((l) => isInert(l, { has: () => false, active: new Set() }));
    functions.active.delete(name);
    return inert;
  }
  return false;
}

// ─── request tools (curl, wget, httpie) ──────────────────────────────────
// The value of an output flag is the file the body is written to, not the URL:
// `curl -fsSL -o $OUT https://host/x.tgz` was once recorded as a health check
// of "$OUT" (refs #771). `-sSo file`, `-XPOST`, `--max-time 5`, `--output=f`.
const VALUE_SHORT = {
  curl: 'AbcCdDeEFHKmoPQrtTuUwxXyYz',
  wget: 'aABDeIilOoPQRTtUwX',
  http: 'aAops', https: 'aAops', xh: 'aAops',
};
const VALUE_LONG = new Set([
  'output', 'header', 'request', 'write-out', 'data', 'data-raw', 'data-binary', 'data-urlencode', 'data-ascii',
  'user', 'user-agent', 'referer', 'max-time', 'connect-timeout', 'retry', 'retry-delay', 'retry-max-time',
  'cacert', 'cert', 'key', 'resolve', 'proxy', 'proxy-user', 'cookie', 'cookie-jar', 'config', 'form',
  'upload-file', 'limit-rate', 'range', 'unix-socket', 'dump-header', 'oauth2-bearer',
  'output-document', 'timeout', 'tries', 'post-data', 'post-file', 'password', 'wait', 'waitretry', 'read-timeout',
  'dns-timeout', 'bind-address', 'directory-prefix', 'auth', 'method',
]);

// The positional arguments of one request-tool call: neither a flag nor a flag's value.
function positionals(tool, args) {
  const valueShort = VALUE_SHORT[tool] || '';
  const out = [];
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--') { out.push(...args.slice(i + 1)); break; }
    if (a === '--url' && args[i + 1] !== undefined) { out.push(args[++i]); continue; }
    if (a.startsWith('--')) {
      if (!a.includes('=') && VALUE_LONG.has(a.slice(2))) i++;
    } else if (a.length > 1 && a[0] === '-') {
      for (let k = 1; k < a.length; k++) {
        if (valueShort.includes(a[k])) { if (k === a.length - 1) i++; break; }
      }
    } else if (!/^\d*[<>]/.test(a)) out.push(a);
  }
  return out;
}

const REQUEST_TOOLS = new Set(['curl', 'wget', 'http', 'https', 'xh']);
// Commands that print or search text: `echo curl http://x/health` mentions a
// tool, it does not run it.
const TEXT_COMMANDS = new Set(['echo', 'printf', 'cat', 'grep', 'egrep', 'fgrep', 'man', 'which', 'type', 'log', 'warn', 'info', 'say', 'die', 'fail']);

// A word with the JSON-array / Dockerfile / unit-file punctuation removed:
// `["curl",` -> `curl`, `ExecStartPost=-/usr/bin/curl` -> `curl`.
function bareWord(w) {
  return w.replace(/^[[\]",]+|[[\]",]+$/g, '').replace(/^[A-Za-z_]\w*=-?/, '');
}

// The request-tool calls in one command, however it is wrapped: through
// `unwrap` (ssh host "curl ...", docker exec c curl, sh -c '...'), else the tool
// anywhere on a config line (`HEALTHCHECK ... CMD curl ...`, `ExecStartPost=`).
function callsInCommand(cmd) {
  const words = cmd.words.map(bareWord);
  const first = commandOf({ words });
  if (first && TEXT_COMMANDS.has(first.name)) return [];
  const calls = unwrap({ ...cmd, words }).filter((l) => REQUEST_TOOLS.has(l.name))
    .map((l) => ({ tool: l.name, targets: positionals(l.name, l.args), line: cmd.line }));
  if (calls.length > 0) return calls;
  const at = words.findIndex((w) => REQUEST_TOOLS.has(w.split('/').pop()));
  if (at < 0) return [];
  const tool = words[at].split('/').pop();
  return [{ tool, targets: positionals(tool, words.slice(at + 1)), line: cmd.line }];
}

// ─── shell text inside YAML ─────────────────────────────────────────────────
// A workflow's shell lives in block scalars (`run: |`, `run: >`, `script: |`, a
// list item `- |`, GitLab / CircleCI / Bitbucket / Azure `script:`/`command:`).
// Their text is indented by the block's own indentation, so a here-document
// terminator inside one never equals its delimiter and the body would run into
// the next step. ONE definition: each block is cut out and DEDENTED by its own
// indentation, so the tokeniser sees real shell, a here-document or an
// unterminated quote ends at THAT block's end, and every finding keeps the
// file's real line number. Plain shell files are untouched (bash needs an exact
// terminator line, or leading tabs with `<<-`).
const BLOCK_HEADER_RE = /^(\s*)(-\s+)?((?:[\w.\-"']+\s*:\s*)?)[|>][+-]?\d?[+-]?\s*(?:#.*)?$/;

function yamlBlocks(content) {
  const lines = content.split(/\r?\n/);
  const rest = lines.slice();
  const blocks = [];
  for (let i = 0; i < lines.length; i++) {
    const m = BLOCK_HEADER_RE.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length + (m[3] ? (m[2] || '').length : 0);
    let end = i;
    let blockIndent = -1;
    for (let j = i + 1; j < lines.length; j++) {
      if (lines[j].trim() === '') { end = j; continue; }
      const ind = lines[j].length - lines[j].trimStart().length;
      if (ind <= keyIndent) break;
      if (blockIndent < 0) blockIndent = ind;
      end = j;
    }
    if (end === i || blockIndent < 0) continue;
    const body = lines.slice(i + 1, end + 1).map((l) => (l.trim() === '' ? '' : l.slice(Math.min(blockIndent, l.length - l.trimStart().length))));
    blocks.push({ start: i + 1, end, lines: body });
    for (let j = i + 1; j <= end; j++) rest[j] = '';
    i = end;
  }
  return { lines, rest, blocks };
}

/**
 * The shell view of a file: `{ lines, cmds, inDoc }`. For a YAML file the lines
 * of every block scalar are dedented, `cmds` are the commands of the plain YAML
 * remainder plus those of each block (line numbers are the file's), and `inDoc`
 * is the set of here-document body lines, found per block so one never reaches
 * into the next. For anything else it is the text as it stands.
 */
function shellView(content, yaml, opts = {}) {
  if (!yaml) {
    const lines = content.split(/\r?\n/);
    return { lines, cmds: splitCommands(content, opts), inDoc: hereDocLines(lines, opts.stats) };
  }
  const y = yamlBlocks(content);
  const lines = y.lines.slice();
  const inDoc = new Set();
  const cmds = splitCommands(y.rest.join('\n'), { ...opts, quotesEndAtEol: true, hereDocs: false });
  for (const b of y.blocks) {
    b.lines.forEach((l, k) => { lines[b.start + k] = l; });
    for (const c of splitCommands(b.lines.join('\n'), { ...opts, quotesEndAtEol: false })) cmds.push({ ...c, line: c.line + b.start });
    for (const k of hereDocLines(b.lines, opts.stats)) inDoc.add(b.start + k);
  }
  cmds.sort((x, y2) => x.line - y2.line);
  return { lines, cmds, inDoc };
}

// Every request-tool call in a file, YAML blocks dedented (see shellView).
function requestCallsOfFile(content, yaml, opts = {}) {
  return shellView(content, yaml, opts).cmds.flatMap(callsInCommand);
}

// Every request-tool call in `text`: `{ tool, targets, line }`, `targets` being
// the positional arguments (the URL), never an output file or a header.
function requestCalls(text, opts = {}) {
  return splitCommands(text, opts).flatMap(callsInCommand);
}

// A positional that is a URL a deploy script can mean: `scheme://host/...`,
// `localhost...`, `127.x...` or a `$VAR` base. Trailing `)` and `#fragment` end it.
const URL_SHAPE = /^(?:https?:\/\/[^\s'"]+|localhost[^\s'"]*|127\.[0-9.]+[^\s'"]*|\$\{?[A-Z_]+\}?[^\s'"]*)$/;
function urlTarget(raw) {
  const t = String(raw).replace(/#.*$/, '').replace(/[)]+$/, '');
  return URL_SHAPE.test(t) ? t : null;
}

// `{ host, path }` of a URL-shaped target. The authority (`http://${HOST}:${PORT}`,
// `$BASE_URL`, `localhost:3000`) is skipped as text, variables included;
// `path` is null when it holds a variable or a shell glob (not statically
// resolvable). `local` is true for a literal loopback/any-address host.
const LOCAL_HOST_RE = /^(?:localhost(?::\d+)?|127\.[0-9.]+(?::\d+)?|0\.0\.0\.0(?::\d+)?|\[::1\](?::\d+)?)$/;
function splitUrl(raw) {
  const rest = String(raw).replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const m = rest.match(/^((?:\$\{[^}]*\}|\$[A-Za-z_]\w*|[^/?#$])*)([^?#]*)/);
  const host = m ? m[1] : '';
  const p = m ? m[2] : '';
  return { host, path: /[$*{}[\]]/.test(p) ? null : (p || '/'), local: LOCAL_HOST_RE.test(host), hostIsVariable: /\$/.test(host) };
}

module.exports = {
  splitCommands, hereDocLines, shellView, requestCallsOfFile, commandOf, unwrap, isInert, notifies, dropFlags, positionals, requestCalls, urlTarget, splitUrl, LOCAL_HOST_RE,
};
