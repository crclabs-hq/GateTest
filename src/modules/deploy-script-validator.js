/**
 * Deploy Script Validator — catches health-check URL mismatches.
 *
 * The outage scenario: a CI deploy script polls /api/health but the app
 * only registers /health — the deploy waits forever, or worse, succeeds
 * because the timeout fires and the script treats silence as OK.
 *
 * This module:
 *   1. Harvests health-check URLs from CI scripts, Dockerfiles, docker-compose,
 *      shell deploy scripts, and systemd units.
 *   2. Harvests registered routes from the codebase (Next.js, Express, Fastify).
 *   3. Flags health-check URLs that don't match any registered route.
 *
 * Also catches:
 *   - Readiness/liveness probe paths in k8s manifests vs registered routes.
 *   - `curl` / `wget` health-check calls in shell scripts vs routes.
 */

'use strict';

const fs   = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule    = require('./base-module');
const { makeAutoFix } = require('../core/ai-fix-engine');
// One tokeniser for shell commands (Doctrine 4): defined in deployContract.
const { requestCalls, urlTarget, pathMatches } = require('./deploy-contract');

// ─── patterns ─────────────────────────────────────────────────────────────

// Health-check URL in CI/shell/docker — two forms:
//   quoted: curl "$BASE_URL/api/health"  →  captures the /path after "
//   unquoted: found by tokenising each request-tool command (harvestRequestCalls)
const HEALTH_URL_RE_QUOTED = /(?:curl|wget|fetch|healthcheck|health.?check|ready.?check|liveness|readiness|probe)[^\n'"]{0,80}(['"`])(\/[a-z/_\-0-9]{1,60})\1/gi;

// k8s probe path — `path:` ONLY (never `mountPath:` / `subPath:` — a secret
// volume mount is not a health URL; 2026-08-18 audit on spring-petclinic).
// The lookbehind refuses ANY identifier character, not just letters:
// `body_path: /tmp/release-notes-header.md` (softprops/action-gh-release) is a
// file, not a probe — `_path` slipped through when only [A-Za-z] was refused
// (self-scan 2026-09-16).
//
// GT-09 (#771): `path: /tmp/e2e-api.log` under `actions/upload-artifact`
// (AlecRae.com .github/workflows/ci.yml:408) was harvested as the probe
// `/tmp/e2e-api` — the `[a-z/_\-0-9]` class stops at the `.`, so the
// FILE EXTENSION that would have given it away was thrown out of the match.
// A probe path is a URL path; a value that carries a file extension
// (`.log`, `.md`, `.json`, `.tgz`) or lives under a filesystem root
// (`/tmp/`, `/var/`, `/home/`, `/opt/`, ...) is a file on disk, not a
// route. The optional second group captures the extension so the harvest
// loop can refuse the match; `/api/health` and `/nope-probe` carry neither
// and still fire.
const K8S_PROBE_RE  = /(?<![A-Za-z0-9_\-.])(?:path|httpGet\.path)\s*:\s*['"]?(\/[a-z/_\-0-9]{1,60})(\.[a-z0-9]{1,8})?['"]?/gi;
const FILESYSTEM_ROOT_RE = /^\/(?:tmp|var|etc|home|usr|opt|root|srv|mnt|dev|proc|sys|run|bin|sbin|lib|lib64)(?:\/|$)/i;

function looksLikeFilePath(urlPath, extension) {
  if (extension) return true;
  return FILESYSTEM_ROOT_RE.test(urlPath);
}

// A browser/app `fetch('/x')` is an API call, not a probe, unless it reads like
// one: the keyword `fetch` is a health harvest only when the path says
// health/ready/live/ping/status AND the call is not a mutating request.
// Gluecron (2026-10-03): `fetch('/admin/deploys/trigger', { method: 'POST' })`
// in admin-deploys-page.tsx and `fetch('/api/v2/claude-loops', …)` in
// claude-deploy.tsx were harvested as health checks only because the FILE NAME
// contains "deploy"; the routes exist (admin-deploys.tsx:68).
const PROBE_PATH_WORD_RE = /health|ready|readiness|live|liveness|ping|alive|status/i;
const MUTATING_METHOD_RE = /method\s*:\s*['"`](?:POST|PUT|PATCH|DELETE)['"`]/i;

// A quoted `/path` is a URL only when something makes it one: a request tool
// (curl, wget, fetch) is the call it is passed to, or the text before it holds
// a `scheme://` URL. A bare keyword (`probe`, `liveness`, `health check`) near a
// quoted filesystem path is prose or a path variable: Tallrig (#17805) had
// `/usr/sbin` and `/opt/vapron/` read as health-check URLs, and a comment
// "its own probe lives under `/__router/`" as a route. A path handed to an
// output/credential flag (`curl -o "/opt/x"`) is a file, never the target.
const REQUEST_TOOL_RE = /^(?:curl|wget|fetch)\b/i;
const FILE_FLAG_BEFORE_RE = /(?:^|\s)(?:-o|-O|-K|--output|--config|--cacert|--cert|--key|--netrc-file|--dump-header|-D)(?:\s+|=)$/;

function isUrlShaped(matched, quoteIndex) {
  const lead = matched.slice(0, quoteIndex);
  if (FILE_FLAG_BEFORE_RE.test(lead)) return false;
  return REQUEST_TOOL_RE.test(matched) || /[a-z][a-z0-9+.-]*:\/\//i.test(lead);
}

function isNonProbeFetch(matched, urlPath, after) {
  if (!/^fetch\b/i.test(matched)) return false;
  if (!PROBE_PATH_WORD_RE.test(urlPath)) return true;
  // Look only at the options object of THIS call, not the rest of the file.
  const call = after.split(/\)\s*[;.\n]/)[0];
  return MUTATING_METHOD_RE.test(call);
}

// Health endpoints a FRAMEWORK registers without any route in the repo:
// Spring Boot Actuator, ASP.NET health checks, k8s conventions.
const FRAMEWORK_BUILTIN_HEALTH = /^\/(?:actuator(?:\/.*)?|livez|readyz|healthz|health\/(?:live|ready)|_health|hc|ping)$/i;

// Next.js App Router route file: app/api/health/route.ts → /api/health
function nextjsRouteFromPath(rel) {
  return rel
    .replace(/\\/g, '/')
    .replace(/^.*?app\//, '/')
    .replace(/\/route\.(ts|js|tsx|jsx)$/, '')
    .replace(/\/\(.*?\)/g, '');
}

// Express / Fastify route definitions
const EXPRESS_HEALTH_RE = /(?:app|router|fastify)\s*\.\s*(?:get|all)\s*\(\s*['"`](\/[^'"`]+)['"`]/g;

// ─── file categorisation ──────────────────────────────────────────────────

// Path TOKENS, not substrings: `lower.includes('deploy')` matched
// `deployable-things.yml`, `undeploy-map.js` and `docs/deployment-notes.md`
// alike. A token is a path segment, or a piece of one split on `. _ -`.
const DEPLOY_TOKENS = new Set(['deploy', 'deploys', 'deployment', 'deployments', 'deployer']);
const K8S_TOKENS = new Set(['k8s', 'kubernetes', 'manifest', 'manifests', ...DEPLOY_TOKENS]);

function pathTokens(rel) {
  return rel.toLowerCase().split('/').flatMap((seg) => [seg, ...seg.split(/[._-]+/)]).filter(Boolean);
}

function isDeployFile(rel) {
  const lower = rel.toLowerCase();
  const base = lower.split('/').pop();
  const segments = lower.split('/');
  const yaml = /\.ya?ml$/.test(lower);
  return (
    base.endsWith('.sh') ||
    pathTokens(rel).some((t) => DEPLOY_TOKENS.has(t)) ||
    base === 'dockerfile' || base.startsWith('dockerfile.') || base.endsWith('.dockerfile') ||
    base === 'docker-compose.yml' || base === 'docker-compose.yaml' ||
    base.endsWith('.service') ||
    (yaml && segments.some((s, i) => s === '.github' && segments[i + 1] === 'workflows'))
  );
}

function isK8sFile(rel) {
  return /\.ya?ml$/i.test(rel) && pathTokens(rel).some((t) => K8S_TOKENS.has(t));
}

// Health URLs from request-tool calls, found by TOKENISING each command
// (flags and their values skipped), so `curl -fsS http://localhost:3000/api/health`
// is harvested, not only `curl http://...` with the URL right after the tool.
// A URL counts when it names a literal local host, or a path that reads like a
// probe: `curl -fsSL https://api.github.com/repos/o/r` and
// `curl "$RAW_BASE/integrations/husky/pre-push"` are downloads (self-scan).
const LOCAL_HOST_RE = /^(?:localhost(?::\d+)?|127\.[0-9.]+(?::\d+)?|0\.0\.0\.0(?::\d+)?|\[::1\](?::\d+)?)$/;
const BARE_PATH_RE = /^\/[a-z/_\-0-9]{1,60}$/i;
function probePathOf(raw) {
  const rest = raw.replace(/^[a-z][a-z0-9+.-]*:\/\//i, '');
  const m = rest.match(/^(\$\{?[A-Za-z_]\w*\}?|[^/?#]*)(\/[^?#]*)?/);
  const p = m && m[2];
  if (!p || !BARE_PATH_RE.test(p)) return null;
  return LOCAL_HOST_RE.test(m[1]) || PROBE_PATH_WORD_RE.test(p) ? p : null;
}

function harvestRequestCalls(content, yaml, add) {
  for (const call of requestCalls(content, { quotesEndAtEol: yaml })) {
    for (const target of call.targets) {
      const raw = urlTarget(target);
      const p = raw && probePathOf(raw);
      if (p) add(p, call.line);
    }
  }
}

// ─── module ────────────────────────────────────────────────────────────────

class DeployScriptValidator extends BaseModule {
  constructor() {
    super('deployScriptValidator', 'Deploy Script Validator — health-check URL consistency');
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    const deployHealthUrls = new Map(); // url → { file, line }
    const registeredRoutes = new Set();

    const allFiles = this._collectFiles(projectRoot, ['*']);
    let deployFiles = 0;

    for (const file of allFiles) {
      // Forward slashes always — the Next.js route regex below matched
      // nothing on Windows (backslash paths), leaving the registry blind.
      const rel = repoRelative(projectRoot, file);
      // Segment-anchored: `rel.includes('.git')` also matched `.github`,
      // which excluded every `.github/workflows/*.yml` — the exact files
      // isDeployFile() names on its last line. That branch was unreachable.
      const segments = rel.split('/');
      if (segments.includes('node_modules') || segments.includes('.git')) continue;
      // Test fixtures are never real deploy config — a *.test.js whose
      // NAME happens to contain "deploy" (isDeployFile() matches by
      // substring) still gets its fixture strings harvested as literal
      // health-check URLs otherwise. tests/deploy-rules-self-scan-*.test.js
      // writes a sample YAML liveness probe (a made-up route with no match
      // anywhere in the app) for its own assertions; the self-scan doesn't
      // know that and reported a mismatch against the real app's routes.
      // Skip via the canonical test-path definition (src/core/test-paths.js).
      if (this._isTestPath(rel)) continue;

      let content;
      try { content = fs.readFileSync(file, 'utf-8'); } catch { continue; }

      // Harvest health-check URLs from deploy/CI files
      if (isDeployFile(rel) || isK8sFile(rel)) {
        deployFiles++;
        let m;
        HEALTH_URL_RE_QUOTED.lastIndex = 0;
        while ((m = HEALTH_URL_RE_QUOTED.exec(content)) !== null) {
          if (!isUrlShaped(m[0], m[0].lastIndexOf(m[1] + m[2]))) continue;
          if (isNonProbeFetch(m[0], m[2], content.slice(m.index + m[0].length, m.index + m[0].length + 160))) continue;
          const url    = m[2].split('?')[0];
          const lineNo = content.slice(0, m.index).split(/\r?\n/).length;
          if (!deployHealthUrls.has(url)) {
            deployHealthUrls.set(url, { file: rel, line: lineNo });
          }
        }
        harvestRequestCalls(content, /\.ya?ml$/i.test(rel), (url, lineNo) => {
          if (!deployHealthUrls.has(url)) deployHealthUrls.set(url, { file: rel, line: lineNo });
        });

        K8S_PROBE_RE.lastIndex = 0;
        while ((m = K8S_PROBE_RE.exec(content)) !== null) {
          // GT-09 (#771): a file on disk is not a probe — see K8S_PROBE_RE.
          if (looksLikeFilePath(m[1], m[2])) continue;
          const url    = m[1].split('?')[0];
          const lineNo = content.slice(0, m.index).split(/\r?\n/).length;
          if (!deployHealthUrls.has(url)) {
            deployHealthUrls.set(url, { file: rel, line: lineNo });
          }
        }
      }

      // Harvest registered routes from app code
      const ext = path.extname(file).toLowerCase();
      if (['.js', '.ts', '.jsx', '.tsx', '.mjs', '.cjs'].includes(ext)) {
        // Next.js App Router
        if (rel.match(/app\/.*route\.(ts|js|tsx|jsx)$/)) {
          registeredRoutes.add(nextjsRouteFromPath(rel));
        }

        // Express / Fastify
        EXPRESS_HEALTH_RE.lastIndex = 0;
        let m2;
        while ((m2 = EXPRESS_HEALTH_RE.exec(content)) !== null) {
          registeredRoutes.add(m2[1]);
        }
      }
    }

    if (deployFiles === 0) {
      // No deploy script, workflow, Dockerfile, unit or manifest to read: that
      // is "not checked", never a pass (Doctrine 1).
      this._notChecked(result, 'no deploy script, CI workflow, Dockerfile, systemd unit or Kubernetes manifest was found, so no health-check URL could be compared with the app routes');
      return;
    }
    if (deployHealthUrls.size === 0) {
      result.addCheck('deploy-script-validator:no-health-checks', true, {
        severity: 'info',
        message: `Read ${deployFiles} deploy/CI file(s); none calls a health-check URL`,
      });
      return;
    }

    // The route registry only understands Next.js / Express / Fastify. On a
    // Spring / Django / Rails / Go repo it is EMPTY — not "no routes exist",
    // but "GateTest cannot see them" — so a mismatch there is our blindness,
    // reported as a warning; framework built-ins (Actuator, /livez) match.
    const registryIsBlind = registeredRoutes.size === 0;
    let mismatches = 0;
    for (const [url, { file, line }] of deployHealthUrls) {
      // Segment match (deployContract's one definition): `/healthz` is not
      // route `/health`, and `app.get('/')` serves only `/`.
      const matched = registeredRoutes.has(url) ||
        FRAMEWORK_BUILTIN_HEALTH.test(url) ||
        Array.from(registeredRoutes).some(r => pathMatches(url, r));

      if (!matched) {
        mismatches++;
        const candidates = Array.from(registeredRoutes)
          .filter(r => r.includes('health') || r.includes('ping') || r.includes('status'))
          .slice(0, 3);

        const candidateHint = candidates.length > 0
          ? ` Registered health-like routes: ${candidates.join(', ')}`
          : ' No health-like routes found in codebase.';

        result.addCheck(`deploy-script-validator:mismatch:${url}`, false, {
          severity: registryIsBlind ? 'warning' : 'error',
          message: `Health-check URL \`${url}\` (from ${file}:${line}) has no matching registered route${registryIsBlind ? ' that GateTest can see (only Next.js/Express/Fastify routes are indexed)' : ''}.${candidateHint}`,
          file,
          line,
          fix: `Either register a \`${url}\` route in your app, or update ${file} to use an existing route.`,
          autoFix: makeAutoFix(
            path.join(projectRoot, file),
            'deploy-script-validator',
            `Health check URL ${url} doesn't match any registered app route`,
            line,
            candidates.length > 0
              ? `Update the health check URL to one of: ${candidates.join(', ')}`
              : `Add a ${url} route handler to your app`
          ),
        });
      }
    }

    if (mismatches === 0) {
      result.addCheck('deploy-script-validator:consistent', true, {
        severity: 'info',
        message: `All ${deployHealthUrls.size} health-check URL(s) match registered routes`,
      });
    }
  }
}

module.exports = DeployScriptValidator;
