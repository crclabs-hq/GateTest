/**
 * Deploy Contract Module — cross-references health-check URLs in deploy scripts
 * and CI YAML run: blocks against actual route handlers in the codebase.
 * Understands framework basePath prefixes (Hono, Express router, Fastify prefix).
 * Catches "curl /health but the route is /api/health" before it reaches production.
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const { repoRelative } = require('../core/repo-path');

// ─── shell command tokeniser (ONE definition, Doctrine 4) ─────────────────
// Imported by deployScriptValidator and rollbackHonesty. The variable-length
// lookbehind regexes this replaced were quadratic (21 s on a 260 KB line) and
// a synchronous regex cannot be timed out, so commands are split in ONE
// linear pass that tracks quotes, `$( )` nesting, comments, line
// continuations and the separators `; && || | & ( )` newline as characters.
// `quotesEndAtEol` (YAML) stops an apostrophe in prose swallowing the file.
// Each command is `{ words, line, sep }`, `sep` being the separator before it.
function splitCommands(text, opts = {}) {
  const commands = [];
  const modes = ['u'];
  let words = [];
  let word = null;
  let line = 1;
  let cmdLine = 1;
  let sep = '';
  const flushWord = () => { if (word !== null) { words.push(word); word = null; } };
  const flushCmd = (next) => {
    flushWord();
    if (words.length) commands.push({ words, line: cmdLine, sep });
    words = [];
    sep = next;
  };
  const begin = () => { if (word === null) { word = ''; if (words.length === 0) cmdLine = line; } };
  const add = (ch) => { begin(); word += ch; };
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    const mode = modes[modes.length - 1];
    const next = text[i + 1];
    if (ch === '\n') {
      line++;
      if ((mode === 'sq' || mode === 'dq') && !opts.quotesEndAtEol) { add(ch); continue; }
      if (mode === 'sq' || mode === 'dq') modes.length = 1;
      flushCmd('\n');
    } else if (mode === 'sq') {
      if (ch === "'") modes.pop(); else add(ch);
    } else if (ch === '\\') {
      if (next === '\n') { line++; i++; if (mode !== 'dq') flushWord(); } else if (next !== undefined) { add(next); i++; }
    } else if (mode === 'dq') {
      if (ch === '"') modes.pop();
      else if (ch === '$' && next === '(') { modes.push('sub'); i++; flushCmd(''); } else add(ch);
    } else if (ch === "'") { begin(); modes.push('sq'); }
    else if (ch === '"') { begin(); modes.push('dq'); }
    else if (ch === '#' && word === null) { while (i + 1 < text.length && text[i + 1] !== '\n') i++; }
    else if (ch === ' ' || ch === '\t' || ch === '\r') flushWord();
    else if (ch === ';') flushCmd(';');
    else if (ch === '|') { if (next === '|') { i++; flushCmd('||'); } else flushCmd('|'); }
    else if (ch === '&') {
      const prev = text[i - 1];
      if (next === '&') { i++; flushCmd('&&'); } else if (prev === '>' || prev === '<' || next === '>') add(ch); else flushCmd('&');
    } else if (ch === '(') { flushCmd('('); modes.push('sub'); }
    else if (ch === ')') { flushCmd(')'); if (mode === 'sub') modes.pop(); }
    else if (ch === '`') flushCmd('`');
    else add(ch);
  }
  flushCmd('');
  return commands;
}

// Words that may sit in front of the real command name.
const PRE_COMMAND = new Set(['if', 'then', 'elif', 'else', 'do', 'while', 'until', '!', '{', 'time', 'sudo', 'exec', 'command', 'nohup', 'env', '-']);

// The command a split command runs, `{ name, args }`, or null. Skips keywords,
// `VAR=value` assignments, a YAML `key:` / list dash and `timeout N`.
function commandOf(cmd) {
  const w = cmd.words;
  let i = 0;
  while (i < w.length) {
    const t = w[i];
    if (PRE_COMMAND.has(t) || /^[A-Za-z_][A-Za-z0-9_]*=/.test(t) || /^[\w.-]+:$/.test(t)) i++;
    else if (t === 'timeout' && w[i + 1] !== undefined) i += 2;
    else break;
  }
  if (i >= w.length) return null;
  return { name: w[i].split('/').pop(), raw: w[i], args: w.slice(i + 1) };
}

// Flags that take a value, per tool. The value of an output flag is the file
// the body is written to, not the URL: `curl -fsSL -o $OUT https://host/x.tgz`
// was once recorded as a health check of "$OUT" (refs #771). `-sSo file`,
// `-XPOST`, `--max-time 5` and `--output=f` are all understood.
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

// The positional arguments of one request-tool call: everything that is
// neither a flag nor a flag's value.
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

// The calls in one command: the request tool may follow `docker exec c`,
// `ssh host`, `sudo`, `HEALTHCHECK ... CMD` or sit inside `sh -c '...'`.
function callsInCommand(cmd, opts, depth) {
  const words = cmd.words.map(bareWord);
  const first = commandOf({ words });
  if (first && TEXT_COMMANDS.has(first.name)) return [];
  const calls = [];
  const shellAt = words.findIndex((w, i) => /^(?:ba|z|da|k)?sh$/.test(w.split('/').pop()) && /^-\w*c$/.test(words[i + 1] || ''));
  if (shellAt >= 0 && words[shellAt + 2] !== undefined && depth < 3) {
    for (const inner of splitCommands(words[shellAt + 2], opts)) calls.push(...callsInCommand({ ...inner, line: cmd.line }, opts, depth + 1));
    return calls;
  }
  const at = words.findIndex((w) => REQUEST_TOOLS.has(w.split('/').pop()));
  if (at < 0) return calls;
  const tool = words[at].split('/').pop();
  calls.push({ tool, targets: positionals(tool, words.slice(at + 1)), line: cmd.line });
  return calls;
}

// Every request-tool call in `text`: `{ tool, targets, line }`, `targets`
// being the positional arguments (the URL), never an output file or a header.
function requestCalls(text, opts = {}) {
  const calls = [];
  for (const cmd of splitCommands(text, opts)) calls.push(...callsInCommand(cmd, opts, 0));
  return calls;
}

// A positional that is a URL a deploy script can mean: `scheme://host/...`,
// `localhost...`, `127.x...` or a `$VAR` base. Trailing `)` and `#fragment`
// end it (`if curl -fsS http://host/api/health; then`, self-scan 2026-09-16).
const URL_SHAPE = /^(?:https?:\/\/[^\s'"]+|localhost[^\s'"]*|127\.[0-9.]+[^\s'"]*|\$\{?[A-Z_]+\}?[^\s'"]*)$/;
function urlTarget(raw) {
  const t = String(raw).replace(/#.*$/, '').replace(/[)]+$/, '');
  return URL_SHAPE.test(t) ? t : null;
}

const HEALTH_WORDS  = /health|ping|ready|alive|status|liveness|readiness/i;

// Route detection
const EXPRESS_ROUTE = /(?:app|router)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)/g;
const FASTIFY_ROUTE = /fastify\.(get|post|put|patch|delete)\s*\(\s*['"`]([^'"`]+)/g;
const HONO_ROUTE    = /(?:app|hono)\.(get|post|put|patch|delete|all)\s*\(\s*['"`]([^'"`]+)/g;

// Base path / prefix detection — covers Hono .basePath(), Express router prefix, Fastify prefix
// Matches: app.basePath('/api'), new Hono().basePath('/api'), hono.basePath('/api')
const HONO_BASE     = /\.basePath\s*\(\s*['"`]([^'"`]+)/g;
const EXPRESS_USE   = /(?:app|server)\.use\s*\(\s*['"`]([^'"`]+)['"`]\s*,\s*(?:router|[a-zA-Z]+Router)/g;
const FASTIFY_PRE   = /fastify\.register\s*\([^,]+,\s*\{[^}]*prefix\s*:\s*['"`]([^'"`]+)/g;

// Next.js App Router handler — `app/api/**/route.{js,ts,jsx,tsx}`.
const APP_ROUTE_RE  = /app\/api\/.+\/route\.[jt]sx?$/;

class DeployContractModule extends BaseModule {
  constructor() {
    super('deployContract', 'Deploy Contract Validator');
    // Opt out of incremental: a health-check URL in a changed deploy script
    // is validated against routes declared in files the diff never touched.
    // A diff-scoped route set would report every one of them as missing.
    this._respectsIncremental = false;
  }

  async run(result, config) {
    const root = config.projectRoot;

    const basePaths = this._findBasePaths(root);
    const rawRoutes = this._findRoutes(root);
    // Expand routes with all known base-path prefixes
    const routes = this._expandRoutes(rawRoutes, basePaths);

    const healthUrls = this._findHealthCheckUrls(root);

    if (healthUrls.length === 0) {
      result.addCheck('deploy-health-urls', true, { severity: 'info', fix: 'No curl/wget health-check calls found in deploy scripts or CI workflows' });
      return;
    }

    for (const { file, path: urlPath, line } of healthUrls) {
      if (!urlPath) {
        result.addCheck('deploy-health-url-unresolvable', true, { severity: 'info', fix: `Dynamic URL in ${repoRelative(root, file)} — cannot statically resolve` });
        continue;
      }

      const matched = routes.some(r => this._pathMatches(urlPath, r));

      if (!matched) {
        const rel = repoRelative(root, file);
        const knownRoutes = routes.slice(0, 10).join(', ');
        const basePrefixes = basePaths.length > 0 ? ` (detected base paths: ${basePaths.join(', ')})` : '';
        result.addCheck(`deploy-contract:${urlPath}`, false, {
          severity: 'error',
          fix: `${rel}:${line || '?'} — deploy curls "${urlPath}" but no route handler matches this path${basePrefixes}.\nKnown routes: ${knownRoutes || '(none found)'}\nFix: correct the URL in the deploy script or add the missing route.`,
          file,
        });
      } else {
        result.addCheck(`deploy-contract:${urlPath}`, true, { severity: 'info', fix: `Health-check URL "${urlPath}" matched to a route handler` });
      }
    }

    // Check for base-path mismatch specifically: the deploy curls a route as
    // it is declared, but the app mounts it under a prefix. A route that is
    // declared WITH the prefix already (Next.js `app/api/health/route.ts` →
    // `/api/health`) is not "missing" it — before 2026-09-16 every such route
    // was flagged against itself whenever any base path existed in the repo.
    for (const { path: urlPath, file, line } of healthUrls.filter(u => u.path)) {
      for (const base of basePaths) {
        const prefix = base.replace(/\/$/, '');
        const routeWithoutBase = rawRoutes.find(r => {
          if (r === prefix || r.startsWith(prefix + '/')) return false;
          // A base path is the mount point of ITS router only. `/healthz`
          // declared in health-probe.ts is not "mounted under /api" because
          // api.ts says `.basePath("/api")` (Gluecron scripts/standalone-
          // deploy.sh:236, 2026-10-03: flagged against /api, /api/v2 and
          // /api/v2/agents at once).
          if (!this._baseMountsRoute(base, r)) return false;
          const withBase = prefix + r;
          return this._pathMatches(urlPath, r) && !this._pathMatches(urlPath, withBase);
        });
        if (routeWithoutBase) {
          result.addCheck(`deploy-contract:basepath:${urlPath}`, false, {
            severity: 'error',
            fix: `${repoRelative(root, file)}:${line || '?'} — deploy curls "${urlPath}" but the route is mounted under basePath "${base}", making the actual URL "${base}${routeWithoutBase}". Missing base-path prefix.`,
            file,
          });
        }
      }
    }
  }

  _findHealthCheckUrls(root) {
    // Shell scripts + CI YAML files. KI #104: shared walk replaces the
    // private `_glob`, which also excluded on path segments ABOVE the
    // project root (a checkout under `.../dist/app` saw no files at all).
    const files = this._collectFiles(root, ['.sh', '.yml', '.yaml', '.bash']);
    const found = [];

    for (const file of files) {
      let content;
      try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
      const yaml = /\.ya?ml$/i.test(file);
      for (const call of requestCalls(content, { quotesEndAtEol: yaml })) {
        for (const target of call.targets) {
          const raw = urlTarget(target);
          // Only flag URLs that look like health-check paths
          if (!raw || (!HEALTH_WORDS.test(raw) && !HEALTH_WORDS.test(file))) continue;
          found.push({ file, url: raw, path: this._urlPath(raw), line: call.line });
        }
      }
    }
    return found;
  }

  /**
   * The path of a health URL, or null when it cannot be resolved statically.
   * The authority (`http://${HOST}:${PORT}`, `$BASE_URL`, `localhost:3000`) is
   * skipped as text, variables included: replacing `${HOST}` with a whole URL
   * produced the path "//localhost:http://localhost/api/..." (self-scan).
   */
  _urlPath(raw) {
    const rest = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
    const m = rest.match(/^(?:\$\{[^}]*\}|\$[A-Za-z_]\w*|[^/?#$])*([^?#]*)/);
    const p = m ? m[1] : '';
    if (p.includes('$')) return null; // a variable in the path: cannot be resolved statically
    try { return new URL(p || '/', 'http://localhost').pathname; } catch { return null; /* error-ok — an unparseable path stays null, the raw string is still recorded */ }
  }

  /**
   * Does `base` mount the router that declares `route`? True when a file that
   * names the base also declares the route (Hono `.basePath()` on the same
   * app), or when the base comes from `app.use(base, someRouter)` in a file
   * that imports the file declaring the route. Unknown provenance is NOT a
   * mount: the check says nothing rather than blaming the script.
   */
  _baseMountsRoute(base, route) {
    const routeFiles = (this._routeFiles && this._routeFiles.get(route)) || new Set();
    const baseEntries = (this._baseFiles && this._baseFiles.get(base)) || [];
    for (const { file, text, viaUse } of baseEntries) {
      if (routeFiles.has(file)) return true;
      if (!viaUse) continue;
      for (const rf of routeFiles) {
        const stem = rf.replace(/\\/g, '/').split('/').pop().replace(/\.[A-Za-z]+$/, '');
        if (stem && new RegExp(`(?:from|require\\s*\\()\\s*['"\`][^'"\`]*[/.]${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`).test(text)) return true;
      }
    }
    return false;
  }

  _findBasePaths(root) {
    const bases = new Set();
    this._baseFiles = new Map();
    const files = this._collectFiles(root, ['.js', '.ts', '.mjs'], ['tests', '__tests__']);

    for (const file of files) {
      let content;
      try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
      // A base path is code, not prose: `// Matches: app.basePath('/api')` in
      // a comment (this module's own header, self-scan 2026-09-16) mounted the
      // whole repo under /api. Strip block and line comments first; the
      // `://` guard keeps URLs inside strings intact.
      content = content
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/(^|[^:'"`\\])\/\/.*$/gm, '$1');

      for (const pattern of [HONO_BASE, EXPRESS_USE, FASTIFY_PRE]) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(content)) !== null) {
          if (m[1] && m[1] !== '/') {
            bases.add(m[1]);
            if (!this._baseFiles.has(m[1])) this._baseFiles.set(m[1], []);
            this._baseFiles.get(m[1]).push({ file, text: content, viaUse: pattern === EXPRESS_USE || pattern === FASTIFY_PRE });
          }
        }
      }
    }
    return [...bases];
  }

  _findRoutes(root) {
    const routes = new Set();
    this._routeFiles = new Map(); // route -> Set(file that declares it)

    // Next.js App Router
    const routeFiles = this._collectFiles(root, ['.js', '.ts', '.jsx', '.tsx'])
      .filter(f => APP_ROUTE_RE.test(f.replace(/\\/g, '/')));
    for (const file of routeFiles) {
      const m = file.replace(/\\/g, '/').match(/app\/api\/(.+)\/route\.[jt]sx?$/);
      if (m) routes.add('/api/' + m[1].replace(/\[([^\]]+)\]/g, ':$1'));
    }

    // Express / Fastify / Hono source
    const sourceFiles = this._collectFiles(root, ['.js', '.ts', '.mjs']);
    for (const file of sourceFiles) {
      let content;
      try { content = fs.readFileSync(file, 'utf8'); } catch { continue; }
      for (const pattern of [EXPRESS_ROUTE, FASTIFY_ROUTE, HONO_ROUTE]) {
        pattern.lastIndex = 0;
        let m;
        while ((m = pattern.exec(content)) !== null) {
          routes.add(m[2]);
          if (!this._routeFiles.has(m[2])) this._routeFiles.set(m[2], new Set());
          this._routeFiles.get(m[2]).add(file);
        }
      }
    }
    return [...routes];
  }

  _expandRoutes(rawRoutes, basePaths) {
    const expanded = new Set(rawRoutes);
    for (const base of basePaths) {
      const prefix = base.replace(/\/$/, '');
      for (const r of rawRoutes) {
        expanded.add(prefix + (r.startsWith('/') ? r : '/' + r));
      }
    }
    return [...expanded];
  }

  /**
   * Does `route` serve `urlPath`? Compared SEGMENT by segment: equal, or the
   * route segment is a parameter (`:id`, `{id}`, `*`, `[id]`) that stands for
   * exactly one URL segment, or a catch-all (`*` last, `:rest*`, `[...slug]`)
   * that stands for the rest. A string prefix matched `/healthz` to route
   * `/health` and EVERY path to `app.get('/')` (stripped prefix "").
   */
  _pathMatches(urlPath, route) {
    const u = urlPath.split('/').filter(Boolean);
    const r = route.split('/').filter(Boolean);
    for (let i = 0; i < r.length; i++) {
      const seg = r[i];
      if (/^\*$|\*$|\.\.\./.test(seg) && i === r.length - 1) return u.length >= i;
      if (i >= u.length) return false;
      if (seg !== u[i] && !/^(?::[^/]+|\{[^}]+\}|\*|\[[^\]]+\])$/.test(seg)) return false;
    }
    return u.length === r.length;
  }
}

DeployContractModule.pathMatches = (urlPath, route) => DeployContractModule.prototype._pathMatches(urlPath, route);
DeployContractModule.splitCommands = splitCommands;
DeployContractModule.commandOf = commandOf;
DeployContractModule.requestCalls = requestCalls;
DeployContractModule.urlTarget = urlTarget;

module.exports = DeployContractModule;
