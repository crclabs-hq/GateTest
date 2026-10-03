/**
 * Deploy Contract Module — cross-references health-check URLs in deploy scripts
 * and CI YAML run: blocks against actual route handlers in the codebase.
 * Understands framework basePath prefixes (Hono, Express router, Fastify prefix).
 * Catches "curl /health but the route is /api/health" before it reaches production.
 */

const BaseModule = require('./base-module');
const fs   = require('fs');
const { repoRelative } = require('../core/repo-path');

// `;` `)` `|` `&` end the URL: `if curl -fsS http://host/api/health; then` is a
// health check of /api/health, not of "/api/health;" (self-scan 2026-09-16).
const CURL_PATTERN  = /curl\s+(?:-[a-zA-Z0-9]+\s+)*['"]?(https?:\/\/[^\s'";)|&]+|localhost[^\s'"#;)|&]*|127\.[0-9.]+[^\s'"#;)|&]*|\$\{?[A-Z_]+\}?[^\s'"#;)|&]*)['"]?/g;
const WGET_PATTERN  = /wget\s+(?:-[a-zA-Z0-9]+\s+)*['"]?(https?:\/\/[^\s'";)|&]+|localhost[^\s'"#;)|&]*|\$\{?[A-Z_]+\}?[^\s'"#;)|&]*)['"]?/g;
// The value of an output flag is the file the body is written to, not the
// URL: `curl -fsSL -o $OUT https://host/tool.tgz` in a workflow named
// status.yml was recorded as a health check of "$OUT" -> "/", and
// `-o /tmp/tool.tgz` hid the real URL on the same line (refs #771). Flag and
// value are blanked before the URL patterns run. curl: `-o <file>`,
// `-o<file>`, `-sSo <file>`, `--output <file>`, `--output=<file>`; wget:
// `-O <file>`, `-O<file>`, `--output-document[=]<file>`.
const CURL_OUTPUT_FLAG = /(?<=\bcurl\s[^|;&]*)(?<=\s)(?:-[a-zA-Z0-9]*o|--output)(?:=|\s*)(?:'[^']*'|"[^"]*"|[^\s'";)|&]+)/g;
const WGET_OUTPUT_FLAG = /(?<=\bwget\s[^|;&]*)(?<=\s)(?:-[a-zA-Z0-9]*O|--output-document)(?:=|\s*)(?:'[^']*'|"[^"]*"|[^\s'";)|&]+)/g;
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
      const lines = content.split(/\r?\n/);

      lines.forEach((rawLine, idx) => {
        // Strip YAML 'run: |' prefix noise
        const line = rawLine.replace(/^\s*-?\s*run:\s*\|?\s*/, '').trim()
          .replace(CURL_OUTPUT_FLAG, ' ').replace(WGET_OUTPUT_FLAG, ' ');

        for (const pattern of [CURL_PATTERN, WGET_PATTERN]) {
          pattern.lastIndex = 0;
          let m;
          while ((m = pattern.exec(line)) !== null) {
            const raw = m[1] || '';
            // Only flag URLs that look like health-check paths
            if (!HEALTH_WORDS.test(raw) && !HEALTH_WORDS.test(file)) continue;

            let urlPath = null;
            try {
              const placeholder = 'http://localhost'; // hardcoded-url-ok — URL parsing placeholder, never used in network calls
              const full = raw.replace(/\$\{?[A-Z_]+\}?/g, placeholder);
              urlPath = new URL(full.startsWith('http') ? full : `${placeholder}${full}`).pathname;
            } catch { /* error-ok — a URL built from a variable cannot be parsed — the path stays null, the raw string is still recorded */ }

            found.push({ file, url: raw, path: urlPath, line: idx + 1 });
          }
        }
      });
    }
    return found;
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

  _pathMatches(urlPath, route) {
    if (urlPath === route) return true;
    const rNorm = route.replace(/:([^/]+)/g, '*').replace(/\{([^}]+)\}/g, '*');
    if (rNorm === urlPath) return true;
    if (urlPath.startsWith(rNorm.replace(/\*$/, '').replace(/\/$/, ''))) return true;
    return false;
  }
}

module.exports = DeployContractModule;
