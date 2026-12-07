/**
 * Deploy Contract Module — cross-references health-check URLs in deploy scripts
 * and CI YAML run: blocks against actual route handlers in the codebase.
 * Understands framework basePath prefixes (Hono, Express router, Fastify prefix).
 * Catches "curl /health but the route is /api/health" before it reaches production.
 *
 * Route discovery lives in src/core/route-registry.js and the shell tokeniser in
 * src/core/shell-commands.js (one definition each, shared with
 * deployScriptValidator and rollbackHonesty). A "matches no route" finding is an
 * ERROR only when the registry is demonstrably complete; with a dynamic or
 * unindexed registration it is a WARNING that says so, and with no or too few
 * routes found it is NOT CHECKED.
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const shell = require('../core/shell-commands');
const registry = require('../core/route-registry');
const { collectClientApiCalls, clientPathMatchesRoutes } = require('../core/client-route-calls');

const { requestCalls, requestCallsOfFile, urlTarget, splitUrl } = shell;
const HEALTH_WORDS  = /health|ping|ready|alive|status|liveness|readiness/i;

// Listen ports a source file declares: `listen(3000)`, `port: 3000`,
// `PORT = 3000`, `process.env.PORT || 3000`, `Bun.serve({ port: 3000 })`.
const LISTEN_PORT = /(?:\.listen\s*\(\s*|\bport["']?\s*[:=]\s*|\bPORT\b[^\n;]{0,40}?(?:\|\||\?\?|=)\s*)['"]?(\d{2,5})\b/gi;
function listenPorts(text) {
  const out = new Set();
  let m;
  LISTEN_PORT.lastIndex = 0;
  while ((m = LISTEN_PORT.exec(text)) !== null) if (+m[1] > 0 && +m[1] < 65536) out.add(m[1]);
  return out;
}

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
    this._cfg = config; // read by `_compare` for absence findings (tree coverage)
    const healthUrls = this._findHealthCheckUrls(root);

    if (healthUrls.length === 0) {
      result.addCheck('deploy-health-urls', true, { severity: 'info', fix: 'No curl/wget health-check calls found in deploy scripts or CI workflows' });
      this._checkClientApiRoutes(result, root);
      return;
    }

    const resolved = healthUrls.filter(u => u.path);
    const skipped = healthUrls.length - resolved.length;
    if (skipped > 0) {
      result.addCheck('deploy-health-url-unresolvable', true, { severity: 'info', fix: `${skipped} health URL(s) hold a variable or shell glob in the path and cannot be resolved statically; not compared with the routes` });
    }
    if (resolved.length === 0) {
      this._checkClientApiRoutes(result, root);
      return;
    }

    const disc = registry.discoverRoutes(this, root);
    this._routeFiles = disc.routeFiles;
    this._baseFiles = disc.baseFiles;
    const verdict = registry.assessRegistry(disc);
    if (verdict.state === 'unchecked') {
      this._notChecked(result, `${resolved.length} health URL(s) found but ${verdict.reason}`);
      return;
    }
    const routes = registry.expandRoutes(disc.routes, disc.mounts);
    this._compare(result, root, resolved, routes, disc, verdict);
    this._checkBasePaths(result, root, resolved, disc);
    this._checkClientApiRoutes(result, root, disc, routes, verdict);
  }

  _checkClientApiRoutes(result, root, preDisc = null, preRoutes = null, preVerdict = null) {
    const clientCalls = collectClientApiCalls(this, root);
    if (clientCalls.length === 0) return;
    const disc = preDisc || registry.discoverRoutes(this, root);
    if ((preVerdict || registry.assessRegistry(disc)).state !== 'complete') return;
    const routes = preRoutes || registry.expandRoutes(disc.routes, disc.mounts);
    if (!routes.some((r) => r === '/api' || r.startsWith('/api/'))) return;
    for (const call of clientCalls) {
      if (clientPathMatchesRoutes(call.path, routes, (u, r) => this._pathMatches(u, r))) continue;
      const rel = repoRelative(root, call.file);
      this._absence(result, this._cfg, `deploy-contract:client-missing-route:${rel}:${call.line}`, {
        severity: 'warning', file: rel, line: call.line,
        message: `${rel}:${call.line} — client calls "${call.path}" but no matching route handler exists in the repository`,
        suggestion: 'Fix the client request path or implement the missing route handler.',
      }, 'no-route-handler');
    }
  }

  _compare(result, root, urls, routes, disc, verdict) {
    for (const { file, path: urlPath, line } of urls) {
      if (routes.some(r => this._pathMatches(urlPath, r))) {
        result.addCheck(`deploy-contract:${urlPath}`, true, { severity: 'info', fix: `Health-check URL "${urlPath}" matched to a route handler` });
        continue;
      }
      const rel = repoRelative(root, file);
      const knownRoutes = routes.slice(0, 10).join(', ');
      const basePrefixes = disc.bases.length > 0 ? ` (detected base paths: ${disc.bases.join(', ')})` : '';
      const certain = verdict.state === 'complete';
      // "No route handler matches" is an ABSENCE: on a partial tree the route
      // file may simply not have been read (src/core/tree-coverage.js).
      this._absence(result, this._cfg, `deploy-contract:${urlPath}`, {
        severity: certain ? 'error' : 'warning',
        fix: `${rel}:${line || '?'} — deploy curls "${urlPath}" but no route handler matches this path${basePrefixes}.\n`
          + (certain ? '' : `Not certain: ${verdict.reason}.\n`)
          + `Known routes: ${knownRoutes || '(none found)'}\nFix: correct the URL in the deploy script or add the missing route.`,
        file,
      }, 'no-route-handler');
    }
  }

  /**
   * The deploy curls a route as it is declared, but the app mounts it under a
   * prefix. A route that is declared WITH the prefix already (Next.js
   * `app/api/health/route.ts` -> `/api/health`) is not "missing" it.
   */
  _checkBasePaths(result, root, urls, disc) {
    const rawRoutes = disc.routes;
    for (const { path: urlPath, file, line, url } of urls) {
      for (const base of disc.bases) {
        const prefix = base.replace(/\/$/, '');
        const routeWithoutBase = rawRoutes.find(r => {
          if (r === prefix || r.startsWith(prefix + '/')) return false;
          // A base path is the mount point of ITS router only. `/healthz`
          // declared in health-probe.ts is not "mounted under /api" because
          // api.ts says `.basePath("/api")` (Gluecron scripts/standalone-
          // deploy.sh:236, 2026-10-03: flagged against /api, /api/v2 and
          // /api/v2/agents at once).
          if (!this._baseMountsRoute(base, r)) return false;
          return this._pathMatches(urlPath, r) && !this._pathMatches(urlPath, prefix + r);
        });
        if (routeWithoutBase && this._probesAnotherService(root, url, base, routeWithoutBase)) {
          result.addCheck(`deploy-contract:basepath:${urlPath}`, true, {
            severity: 'info',
            fix: `Probe ${url} names a port that the app declaring basePath "${base}" does not listen on; not compared with its routes (a different service).`,
          });
        } else if (routeWithoutBase) {
          result.addCheck(`deploy-contract:basepath:${urlPath}`, false, {
            severity: 'error',
            fix: `${repoRelative(root, file)}:${line || '?'} — deploy curls "${urlPath}" but the route is mounted under basePath "${base}", making the actual URL "${base}${routeWithoutBase}". Missing base-path prefix.`,
            file,
          });
        }
      }
    }
  }

  /**
   * A probe URL is judged against an app's basePath only when its port can be
   * that app's. A literal port that the app's own package declares as its
   * listen port and the URL does not match, or one that only a source file
   * OUTSIDE the app's package listens on, is another service. Unknown on both
   * sides stays judged (nothing says it is a different service).
   */
  _probesAnotherService(root, rawUrl, base, route) {
    const m = rawUrl && /^(?:[a-z][a-z0-9+.-]*:\/\/)?[^/?#]*:(\d{2,5})(?=[/?#]|$)/i.exec(rawUrl);
    if (!m) return false;
    const port = m[1];
    const entries = (this._baseFiles && this._baseFiles.get(base)) || [];
    const routeFiles = (this._routeFiles && this._routeFiles.get(route)) || new Set();
    // Owners are the files that MOUNT the route under this base, not every file that
    // declares a same-named route: a second service's own `/health` (a Bun.serve
    // handler on another port) is not the /api app, so its listen port must not
    // make a probe of that port look like the app's.
    const owners = new Set(entries.map(e => e.file));
    for (const rf of routeFiles) if (this._baseMountsRouteFile(base, rf)) owners.add(rf);
    const appDirs = new Set([...owners].map(f => this._packageDir(root, f)));
    // The app's package owns every file whose nearest package.json is its own;
    // a listener in a DIFFERENT package is another service. Directories inside
    // one package say nothing (routes in src/routes, listen in src/server.ts).
    const appPorts = new Set();
    const foreign = new Set();
    for (const f of this._collectFiles(root, ['.ts', '.tsx', '.js', '.mjs', '.cjs'])) {
      if (this._isTestPath(f)) continue;
      let text;
      try { text = fs.readFileSync(f, 'utf8'); } catch { continue; }
      if (text.length > 400000) continue;
      const mine = appDirs.has(this._packageDir(root, f));
      for (const p of listenPorts(registry.stripComments(text))) (mine ? appPorts : foreign).add(p);
    }
    if (appPorts.size > 0) return !appPorts.has(port);
    return foreign.has(port);
  }

  /** Nearest ancestor directory with a package.json (else the project root). */
  _packageDir(root, file) {
    let dir = path.dirname(file);
    while (dir.length >= root.length && dir !== path.dirname(dir)) {
      if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
      dir = path.dirname(dir);
    }
    return root;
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
      for (const call of requestCallsOfFile(content, yaml)) {
        for (const target of call.targets) {
          const raw = urlTarget(target);
          const url = raw && splitUrl(raw);
          if (!url || !this._isAppHealthUrl(raw, url, file)) continue;
          found.push({ file, url: raw, path: url.path, line: call.line });
        }
      }
    }
    return found;
  }

  /**
   * Is this URL the APP's health endpoint? A literal loopback host is, when the
   * URL or the file name reads like a health check. Any other host (a `$VAR`
   * base, an external service) is only when its PATH says health: a
   * `$PING_URL/fail` or `https://hc-ping.example/<id>` monitoring ping is not one
   * of the app's routes, whatever the script is called.
   */
  _isAppHealthUrl(raw, url, file) {
    if (url.local) return HEALTH_WORDS.test(raw) || HEALTH_WORDS.test(file);
    return url.path !== null && HEALTH_WORDS.test(url.path);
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
    for (const rf of routeFiles) if (this._baseMountsRouteFile(base, rf)) return true;
    return false;
  }

  /** Does `base` mount the router declared in `routeFile`? (see _baseMountsRoute) */
  _baseMountsRouteFile(base, routeFile) {
    const baseEntries = (this._baseFiles && this._baseFiles.get(base)) || [];
    for (const { file, text, viaUse } of baseEntries) {
      if (file === routeFile) return true;
      if (!viaUse) continue;
      const stem = routeFile.replace(/\\/g, '/').split('/').pop().replace(/\.[A-Za-z]+$/, '');
      if (stem && new RegExp(`(?:from|require\\s*\\()\\s*['"\`][^'"\`]*[/.]${stem.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}['"\`]`).test(text)) return true;
    }
    return false;
  }

  /** Segment match; see route-registry `pathMatches`. */
  _pathMatches(urlPath, route) {
    return registry.pathMatches(urlPath, route);
  }
}

DeployContractModule.pathMatches = registry.pathMatches;
// The shell tokeniser lives in src/core/shell-commands.js; re-exported so the
// modules and tests that imported it from here keep working.
Object.assign(DeployContractModule, {
  splitCommands: shell.splitCommands, commandOf: shell.commandOf, requestCalls, urlTarget, splitUrl,
});

module.exports = DeployContractModule;
