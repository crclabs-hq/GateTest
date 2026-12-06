/**
 * Web Headers Module — security-header misconfiguration + CORS abuse.
 *
 * Every production web app is one missing header away from a real
 * bug bounty payout. CSP absent? XSS lands every time. HSTS absent?
 * MITM on first-visit wifi. `Access-Control-Allow-Origin: *` combined
 * with `Access-Control-Allow-Credentials: true`? Cross-site credential
 * theft. This module reads the config files where headers actually
 * get set — not just runtime responses — so it works offline against
 * the repo itself.
 *
 * Scanned configs (discovery):
 *
 *   - next.config.{js,mjs,ts} — Next.js `async headers()` block
 *   - vercel.json / vercel.toml — `headers` array
 *   - netlify.toml / _headers — Netlify header config
 *   - Express/Fastify/Koa source — `app.use(helmet())`, manual
 *     `res.setHeader` / `res.header` / `reply.header` calls
 *   - nginx.conf / *.nginx — `add_header` directives
 *   - Cloudfront / ALB / API Gateway snippets are out of scope for
 *     this scan (that's `gatetest --module terraform` or cloud-native
 *     tooling).
 *
 * Rules:
 *
 *   error:   CORS `Access-Control-Allow-Origin: *` co-occurs with
 *            `Access-Control-Allow-Credentials: true` — spec says
 *            browsers reject this, but several frameworks ship it
 *            anyway and old clients / server-to-server usage don't
 *            enforce the rejection.
 *            (rule: `web-headers:cors-wildcard-with-credentials:<rel>:<line>`)
 *   error:   CSP contains `unsafe-eval` — re-enables `eval()`-class
 *            attacks in the browser.
 *            (rule: `web-headers:csp-unsafe-eval:<rel>:<line>`)
 *   warning: CSP contains `unsafe-inline` — re-enables inline-script XSS.
 *            (rule: `web-headers:csp-unsafe-inline:<rel>:<line>`)
 *   warning: Header config exists but no `Content-Security-Policy`
 *            header is set. (per-config file)
 *            (rule: `web-headers:missing-csp:<rel>`)
 *   warning: Header config exists but no `Strict-Transport-Security`
 *            (rule: `web-headers:missing-hsts:<rel>`)
 *   warning: Header config exists but no `X-Frame-Options` and no CSP
 *            `frame-ancestors` — clickjacking surface.
 *            (rule: `web-headers:missing-frame-options:<rel>`)
 *   warning: HSTS max-age < 15552000 (180 days) — below Mozilla guidance.
 *            (rule: `web-headers:hsts-short:<rel>:<line>`)
 *   info:    No `X-Content-Type-Options: nosniff` — MIME-sniff
 *            vectors still exist in some browsers.
 *            (rule: `web-headers:missing-nosniff:<rel>`)
 *
 * Because this scan is line-heuristic, it targets config files and
 * clear header-setting call-sites. We don't try to evaluate runtime
 * middleware chains — that's what a black-box DAST would do.
 *
 * TODO(gluecron): when Gluecron ships deploy-config YAML, mirror
 * these rules to whatever header surface it lands on.
 */

const fs = require('fs');
const { honoured } = require('../core/inline-markers');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { CSP_UNSAFE_EVAL_TOKEN } = require('../core/reliability/url-prober');
// One definition of directive-aware `unsafe-inline` classification (issue
// #681 item 3), shared with src/scanners/server-scanner.js.
const { classifyUnsafeInline } = require('../core/csp-analyzer');
const { literalKindAt } = require('../core/source-strip');
const { duplicateHeaderChecks } = require('./web-headers-duplicates');

const ACAO_WILDCARD_RE = /\baccess-control-allow-origin["'\s:,\]=)]+(?:value["'\s:]+)?\*(?:["'\s;,)}]|$)/i;
const ACAC_TRUE_RE = /\baccess-control-allow-credentials["'\s:,\]=)]+(?:value["'\s:]+)?true\b/i;
const CORS_BRANCH_SEP_RE = /\belse\b|^\s*(?:case\b|default\s*:)|^\s*(?:router|app)\.\w+\s*\(|^\s*(?:export\s+)?(?:async\s+)?function\b|^\s*(?:location|server)\s+/i;
const CORS_LINE_HINT_RE = /access-control-allow-(?:origin|credentials)|\bvalue["']?\s*:/i;
const C_COMMENT_EXTS = new Set(['.js', '.mjs', '.cjs', '.jsx', '.ts', '.tsx', '.mts', '.cts', '.css', '.scss', '.less', '.go', '.php', '.java', '.kt', '.rs', '.cs', '.scala', '.c', '.cc', '.cpp', '.h', '.hpp', '.swift']);

function _prevOpenTick(maskedLines, i) {
  for (let k = i - 1; k >= 0; k -= 1) if ((maskedLines[k] || '').trim()) return maskedLines[k].split('`').length % 2 === 0;
  return false;
}

function _stripCorsLine(lines, maskedLines, i) {
  const raw = lines[i]; const masked = maskedLines[i] || '';
  if (masked === raw) return raw.trim() ? raw : '';
  if (!masked.trim() && _isCommentLine(raw.trim())) return '';
  if (!CORS_LINE_HINT_RE.test(raw)) return masked.trim() ? masked : '';
  const parts = [];
  let parity = 0; let seen = false; let inherited = null;
  for (let j = 0; j < raw.length;) {
    const start = j;
    if (masked[j] === raw[j]) {
      for (; j < raw.length && masked[j] === raw[j]; j += 1) {
        const c = masked.charCodeAt(j);
        if (c === 34 || c === 39 || c === 96) {
          if (inherited || (!seen && c === 96 && _prevOpenTick(maskedLines, i))) inherited = false;
          else parity ^= c === 34 ? 1 : (c === 39 ? 2 : 4);
        }
        if (c > 32) seen = true;
      }
      parts.push(raw.slice(start, j));
    } else {
      while (j < raw.length && masked[j] !== raw[j]) j += 1;
      if (!seen && inherited === null) inherited = literalKindAt(lines, maskedLines, i, start) === 'string';
      parts.push(inherited || parity !== 0 ? raw.slice(start, j) : ' '.repeat(j - start));
    }
  }
  const out = parts.join(''); return out.trim() ? out : '';
}

function _findCorsWildcardWithCredentials(lines, file, maskedLines) {
  const ext = path.extname(file || '').toLowerCase();
  const cleaned = C_COMMENT_EXTS.has(ext) && maskedLines
    ? lines.map((_, i) => _stripCorsLine(lines, maskedLines, i))
    : lines.map((l) => { const tr = l.trim(); return !tr || (ext !== '.json' && tr.startsWith('#')) ? '' : l; });
  const wLines = [];
  const cLines = [];
  for (let i = 0; i < cleaned.length; i += 1) {
    const l = cleaned[i];
    if (!l || honoured('web-headers-ok', /\bweb-headers-ok\b/.test(lines[i]) || (i > 0 && /\bweb-headers-ok\b/.test(lines[i - 1])))) continue;
    const pair = i + 1 < cleaned.length && /^\s*["']?value["']?\s*:/.test(cleaned[i + 1]) ? `${l} ${cleaned[i + 1]}` : l;
    if (ACAO_WILDCARD_RE.test(pair)) wLines.push(i);
    if (ACAC_TRUE_RE.test(pair)) cLines.push(i);
  }
  for (const w of wLines) {
    for (const c of cLines) {
      if (Math.abs(w - c) > 12) continue;
      if (!cleaned.slice(Math.min(w, c) + 1, Math.max(w, c)).some((s) => CORS_BRANCH_SEP_RE.test(s))) return w + 1;
    }
  }
  return null;
}

const COMMENT_LINE_PREFIXES = ['//', '#', '/*', '*', '--'];
const _isCommentLine = (trimmed) => COMMENT_LINE_PREFIXES.some((m) => trimmed.startsWith(m));

const EXTRA_EXCLUDES = ['.terraform'];
const CONFIG_NAMES = ['next.config.js', 'next.config.mjs', 'next.config.ts', 'vercel.json', 'netlify.toml', '_headers', 'nginx.conf'];
const DIRECTIVE_CONFIG_NAMES = ['.htaccess', 'Caddyfile', 'httpd.conf', 'apache2.conf', 'haproxy.cfg'];
const HEADER_DIRECTIVE_RE = /^\s*(?:Header\s+(?:always\s+|onsuccess\s+)?(?:set|add|append|merge|edit)\b|header\s+[+-]?[A-Za-z-]|add_header\b|http-response\s+(?:set|add)-header\b)/im;
const CONFIG_EXTENSIONS = ['.nginx'];
const SERVER_SOURCE_EXTS = new Set(['.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts', '.py', '.go', '.rb', '.php', '.java', '.kt', '.rs', '.cs', '.scala', '.ex', '.exs', '.conf']);
const HEADER_HINTS = /content-security-policy|strict-transport-security|x-frame-options|frame-ancestors|x-content-type-options|access-control-allow-(?:origin|credentials)|\bhelmet\b|\bsetHeader\b|reply\.header|res\.header|\bctx\.set\b|\bwriteHead\s*\(|headers\s*:/i;
const MAX_SNIFF_BYTES = 1024 * 1024;
const HSTS_MIN_MAX_AGE = 15552000; // 180 days, aligns with Mozilla

/** Read a header by lowercase name from either a WHATWG `Headers`-like
 *  object (`.get(name)`) or a plain `{ [name]: value }` object — the two
 *  shapes a caller can reasonably hand us for one already-fetched response. */
function _headerGet(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') return headers.get(name) || null;
  const key = Object.keys(headers).find((k) => k.toLowerCase() === name);
  return key ? headers[key] : null;
}

/**
 * The live-response equivalent of this module's static-file rules: same
 * signals (CSP present/unsafe-eval/unsafe-inline, HSTS present/max-age,
 * X-Frame-Options or frame-ancestors, X-Content-Type-Options, CORS
 * wildcard+credentials), read from actual response headers instead of
 * source config. Exported so `/api/scan/url` and the hosted web scan can
 * both call it — one definition (Doctrine §4) — rather than keeping two
 * header-rule lists that drift.
 *
 * @param {unknown} headers — WHATWG Headers-like or plain object
 * @returns {Array<{id:string, severity:'error'|'warning'|'info', message:string, suggestion:string}>}
 */
function liveHeaderChecks(headers) {
  const findings = [];
  const csp = _headerGet(headers, 'content-security-policy');
  const hsts = _headerGet(headers, 'strict-transport-security');
  const xfo = _headerGet(headers, 'x-frame-options');
  const nosniff = _headerGet(headers, 'x-content-type-options');
  const acao = _headerGet(headers, 'access-control-allow-origin');
  const acac = _headerGet(headers, 'access-control-allow-credentials');

  if (!csp) {
    findings.push({
      id: 'live-missing-csp', severity: 'warning',
      message: 'No Content-Security-Policy header on the live response — XSS payloads run with the full permissions of the origin',
      suggestion: "Add a strict CSP starting from default-src 'self'; script-src 'self' and open only what you need.",
    });
  } else {
    if (CSP_UNSAFE_EVAL_TOKEN.test(csp)) {
      findings.push({
        id: 'live-csp-unsafe-eval', severity: 'error',
        message: 'Content-Security-Policy contains `unsafe-eval` — re-enables eval()/new Function() class attacks',
        suggestion: 'Refactor away from eval, or use a strict-dynamic + nonce CSP instead.',
      });
    }
    // Directive-aware (issue #681 item 3): 'unsafe-inline' in script-src (or
    // default-src when script-src is absent) can execute injected script —
    // stays a warning. 'unsafe-inline' ONLY in style-src cannot execute
    // script, so a site that deliberately keeps it there for inline style
    // assets (while locking script-src down with a nonce) gets an info
    // note naming the directive instead of the same warning.
    const unsafeInline = classifyUnsafeInline(csp);
    if (unsafeInline && unsafeInline.severity === 'warning') {
      findings.push({
        id: 'live-csp-unsafe-inline', severity: 'warning',
        message: `Content-Security-Policy contains \`unsafe-inline\` in ${unsafeInline.directive} — inline <script>/onclick= XSS payloads execute as if CSP weren't there`,
        suggestion: 'Replace with a per-request nonce (script-src \'nonce-{nonce}\') or strict-dynamic.',
      });
    } else if (unsafeInline) {
      findings.push({
        id: 'live-csp-unsafe-inline-style-only', severity: 'info',
        message: `Content-Security-Policy contains \`unsafe-inline\` in ${unsafeInline.directive} only — inline styles cannot execute script, so this is lower risk than an inline-script hole`,
        suggestion: 'If practical, replace with a per-request nonce (style-src \'nonce-{nonce}\') to close even this smaller surface.',
      });
    }
  }

  if (!hsts) {
    findings.push({
      id: 'live-missing-hsts', severity: 'warning',
      message: 'No Strict-Transport-Security header on the live response — first-visit MITM downgrade is still possible',
      suggestion: 'Add Strict-Transport-Security: max-age=31536000; includeSubDomains; preload once HTTPS works everywhere.',
    });
  } else {
    const m = /max-age\s*=\s*(\d+)/i.exec(hsts);
    if (m && !Number.isNaN(Number(m[1])) && Number(m[1]) < HSTS_MIN_MAX_AGE) {
      findings.push({
        id: 'live-hsts-short', severity: 'warning',
        message: `Strict-Transport-Security max-age=${m[1]} — below Mozilla's 180-day (15552000) recommendation`,
        suggestion: 'Use max-age=31536000; includeSubDomains; preload.',
      });
    }
  }

  if (!xfo && !(csp && /frame-ancestors/i.test(csp))) {
    findings.push({
      id: 'live-missing-frame-options', severity: 'warning',
      message: 'No X-Frame-Options and no CSP frame-ancestors on the live response — clickjacking surface',
      suggestion: 'Add X-Frame-Options: DENY (or SAMEORIGIN), and/or frame-ancestors \'none\' in CSP.',
    });
  }

  if (!nosniff) {
    findings.push({
      id: 'live-missing-nosniff', severity: 'info',
      message: 'No X-Content-Type-Options header on the live response — legacy browsers may still MIME-sniff',
      suggestion: 'Add X-Content-Type-Options: nosniff.',
    });
  }

  if (acao === '*' && /\btrue\b/i.test(acac || '')) {
    findings.push({
      id: 'live-cors-wildcard-with-credentials', severity: 'error',
      message: 'Access-Control-Allow-Origin: * co-occurs with Access-Control-Allow-Credentials: true — cross-site credential theft surface',
      suggestion: 'Echo the request\'s Origin back only for a maintained allow-list, or drop Allow-Credentials.',
    });
  }

  findings.push(...duplicateHeaderChecks(headers));

  return findings;
}

class WebHeadersModule extends BaseModule {
  constructor() {
    super(
      'webHeaders',
      'Web Headers — CSP/HSTS/XFO/CORS misconfig across Next.js, nginx, Apache, Caddy, hosting-platform config files and server source in any language',
    );
  }

  async run(result, config) {
    const projectRoot = config.projectRoot;

    // Hosted URL scan: no repo checked out, but the route fetched the page
    // once and shared it via config.livePage — check the ACTUAL response
    // headers instead of reading source. (Doctrine §4, one definition:
    // _liveHeaderChecks is also what website-scanner.ts's /api/scan/url
    // path is documented to need — see that file's header comment.)
    if (config && config.livePage) {
      // Under --crawl the crawler hands over every page it fetched (#815):
      // each response's headers are audited, findings folded per page.
      const pages = this._crawledPages(config);
      if (pages) this._runLiveCrawl(pages, config.livePage, result);
      else this._runLive(config.livePage, result);
      return;
    }

    if (this._isUrlOnlyScan(config)) {
      // A URL-only scan (no projectRoot, or a `targetUrl`/`webUrl` hosted
      // scan) with no shared page fetch either — this module reads source
      // files, it cannot fabricate a pass for a URL it never looked at
      // (distinct from a REAL repo with genuinely no header config, below).
      this._notChecked(result, 'this module reads source files (header config), not a live URL — no project files or fetched page were provided for this scan');
      return;
    }

    // Shared walk from BaseModule — honours --diff/--pr scoping (KI #104).
    // '*' because header config has no single extension (_headers,
    // nginx.conf, vercel.json, …); the filename/content predicate is
    // applied on top of it exactly as the old private walk did.
    const files = this._collectFiles(projectRoot, ['*'], EXTRA_EXCLUDES)
      .filter((f) => this._isHeaderFile(f, path.basename(f)));

    if (files.length === 0) {
      result.addCheck('web-headers:no-files', true, {
        severity: 'info',
        message: 'No web-header config files found — skipping',
      });
      return;
    }

    result.addCheck('web-headers:scanning', true, {
      severity: 'info',
      message: `Scanning ${files.length} web-header config file(s)`,
    });

    let totalIssues = 0;
    for (const file of files) {
      totalIssues += this._scanFile(file, projectRoot, result);
    }

    result.addCheck('web-headers:summary', true, {
      severity: 'info',
      message: `Web headers scan: ${files.length} file(s), ${totalIssues} issue(s)`,
    });
  }

  /**
   * Live-URL mode: `livePage` is `{ url, status, headers, html }` from ONE
   * shared fetch the route already made (config.livePage) — this module
   * never fetches on its own. `headers` is anything duck-typed like a
   * WHATWG `Headers` (a `.get(name)` method) or a plain object.
   */
  _runLive(livePage, result) {
    const issues = this._auditLivePage(livePage, result);
    result.addCheck('web-headers:live-summary', true, {
      severity: 'info',
      message: issues === 0
        ? 'Live security headers check: no issues found'
        : `Live security headers check: ${issues} issue(s) found on the fetched response`,
    });
  }

  /**
   * Every page the crawl fetched (#815), each response's headers audited by
   * `_auditLivePage` and folded per finding by `BaseModule#_foldLivePages`
   * — a site-wide missing HSTS is one finding listing every page. A page
   * the engine kept no headers for (the browser crawl) is not audited; if
   * none has any, the entry page's own fetch is audited as before.
   */
  _runLiveCrawl(pages, livePage, result) {
    const withHeaders = pages.filter((p) => p.headers);
    if (withHeaders.length === 0) {
      this._runLive(livePage, result);
      return;
    }
    const issues = this._foldLivePages(withHeaders, result, (page, sink) => this._auditLivePage(page, sink));
    result.addCheck('web-headers:live-summary', true, {
      severity: 'info',
      message: issues === 0
        ? `Live security headers check: no issues found on ${withHeaders.length} crawled page(s)`
        : `Live security headers check: ${issues} distinct issue(s) found across ${withHeaders.length} crawled page(s)`,
    });
  }

  /** The checks themselves, against one live response. Returns the issue count. */
  _auditLivePage(livePage, result) {
    const findings = liveHeaderChecks(livePage && livePage.headers);
    for (const f of findings) {
      result.addCheck(`web-headers:${f.id}`, false, {
        severity: f.severity,
        message: f.message,
        suggestion: f.suggestion,
      });
    }
    return findings.length;
  }

  _isHeaderFile(full, basename) {
    if (CONFIG_NAMES.includes(basename)) return true;
    const ext = path.extname(basename).toLowerCase();
    if (CONFIG_EXTENSIONS.includes(ext)) return true;
    const isDirectiveConfig = DIRECTIVE_CONFIG_NAMES.includes(basename);
    // Server source code (any language) that mentions a header this
    // module has a rule for, or a directive config that sets a header.
    if (isDirectiveConfig || SERVER_SOURCE_EXTS.has(ext)) {
      try {
        if (fs.statSync(full).size > MAX_SNIFF_BYTES) return false;
        const content = fs.readFileSync(full, 'utf-8');
        if (isDirectiveConfig) return HEADER_DIRECTIVE_RE.test(content);
        if (HEADER_HINTS.test(content)) return true;
      } catch { return false; } // error-ok — unreadable file: nothing to scan, the walk already listed it
    }
    return false;
  }

  _scanFile(file, projectRoot, result) {
    let content;
    try {
      content = fs.readFileSync(file, 'utf-8');
    } catch { return 0; }

    const rel = repoRelative(projectRoot, file);

    // Skip the module's own source — its pattern strings match its own rules.
    const relUnix = rel.replace(/\\/g, '/');
    if (/(?:^|\/)src[\\/]modules[\\/]/.test(relUnix)) return 0;

    // Skip test/spec/fixture paths (KI #43; shared BaseModule definition).
    if (this._isTestPath(relUnix)) return 0;

    const lines = content.split(/\r?\n/);
    let issues = 0;
    const lowerContent = content.toLowerCase();

    // Track which headers appear somewhere in this file
    const seen = {
      csp: /content-security-policy/i.test(content),
      hsts: /strict-transport-security/i.test(content),
      xfo: /x-frame-options/i.test(content),
      frameAncestors: /frame-ancestors/i.test(content),
      nosniff: /x-content-type-options/i.test(content),
      helmetAllDefaults: /\bhelmet\s*\(\s*\)/.test(content),
    };

    // Pass 1: per-line rules
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) continue;

      // Suppressor: `// web-headers-ok` on same line or previous line
      const prevLine = i > 0 ? lines[i - 1] : '';
      if (honoured('web-headers-ok', /\bweb-headers-ok\b/.test(line) || /\bweb-headers-ok\b/.test(prevLine))) continue;

      // A comment line ("// NO 'unsafe-eval'") mentions the directive
      // without setting it — do not let it fire the CSP token checks below.
      if (_isCommentLine(trimmed)) continue;

      // CSP: unsafe-eval / unsafe-inline. Look only on lines that
      // include a CSP directive marker.
      if (/content-security-policy|frame-ancestors|default-src|script-src|style-src|object-src/i.test(line)) {
        if (CSP_UNSAFE_EVAL_TOKEN.test(line)) {
          issues += this._flag(result, `web-headers:csp-unsafe-eval:${rel}:${i + 1}`, {
            // isTest files return 0 above, before this line is reachable.
            severity: 'error',
            file: rel,
            line: i + 1,
            message: 'Content-Security-Policy contains `unsafe-eval` — re-enables `eval()`/`new Function()` and the entire class of attacks CSP is supposed to block',
            suggestion: 'Refactor away from eval (bundlers, template engines, JSON.parse). If you truly need it for a known script, use a strict-dynamic + nonce CSP instead.',
          });
        }
        if (/['"`]?unsafe-inline['"`]?/i.test(line)) {
          issues += this._flag(result, `web-headers:csp-unsafe-inline:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            message: 'Content-Security-Policy contains `unsafe-inline` — inline `<script>` / `onclick=` XSS payloads execute as if CSP weren\'t there',
            suggestion: 'Replace with a per-request nonce (`script-src \'nonce-{nonce}\'`) or strict-dynamic. Move inline handlers to addEventListener.',
          });
        }
      }

      // HSTS max-age check
      const hstsMatch = line.match(/max-age\s*=\s*(\d+)/i);
      if (hstsMatch && /strict-transport-security/i.test(lowerContent.slice(
        Math.max(0, content.toLowerCase().indexOf(line.toLowerCase()) - 200),
        content.toLowerCase().indexOf(line.toLowerCase()) + line.length,
      ))) {
        const val = parseInt(hstsMatch[1], 10);
        if (!Number.isNaN(val) && val < HSTS_MIN_MAX_AGE) {
          issues += this._flag(result, `web-headers:hsts-short:${rel}:${i + 1}`, {
            severity: 'warning',
            file: rel,
            line: i + 1,
            maxAge: val,
            message: `Strict-Transport-Security max-age=${val} — below Mozilla's 180-day (15552000) recommendation`,
            suggestion: 'Use `max-age=31536000; includeSubDomains; preload` once you\'re confident HTTPS works everywhere.',
          });
        }
      }
    }

    // Pass 2: CORS wildcard + credentials co-occurrence (comment-free, same block)
    const hasCorsPair = /access-control-allow-origin/i.test(content) && /access-control-allow-credentials/i.test(content);
    const maskedLines = hasCorsPair && C_COMMENT_EXTS.has(path.extname(file).toLowerCase()) ? this._maskedLines(content, rel) : null;
    const corsWildcardLine = hasCorsPair ? _findCorsWildcardWithCredentials(lines, file, maskedLines) : null;
    if (corsWildcardLine !== null) {
      issues += this._flag(result, `web-headers:cors-wildcard-with-credentials:${rel}:${corsWildcardLine}`, {
        severity: 'error',
        file: rel,
        line: corsWildcardLine,
        message: '`Access-Control-Allow-Origin: *` co-occurs with `Access-Control-Allow-Credentials: true` — cross-site credential theft surface, and browsers should (but don\'t always) reject it',
        suggestion: 'Echo the request\'s `Origin` back only for a maintained allow-list of origins, or drop `Allow-Credentials`.',
      });
    }

    // Pass 3: missing-header warnings — ONLY for files that appear to
    // be deliberately setting *some* headers (otherwise a middleware
    // file that uses res.setHeader for one thing gets spammed).
    const looksLikeHeaderConfig =
      CONFIG_NAMES.includes(path.basename(file)) ||
      CONFIG_EXTENSIONS.includes(path.extname(file).toLowerCase()) ||
      // an `.htaccess` / Caddyfile only reaches here when it carries a
      // header directive (see _isHeaderFile), so it IS header config
      DIRECTIVE_CONFIG_NAMES.includes(path.basename(file)) ||
      /(?:async\s+)?headers\s*\(\s*\)\s*{/.test(content);

    if (looksLikeHeaderConfig) {
      if (!seen.csp) {
        issues += this._flag(result, `web-headers:missing-csp:${rel}`, {
          severity: 'warning',
          file: rel,
          message: `${rel} sets response headers but no Content-Security-Policy — XSS payloads run with the full permissions of the origin`,
          suggestion: 'Add a strict CSP starting from `default-src \'self\'; script-src \'self\'` and open only what you need.',
        });
      }
      if (!seen.hsts) {
        issues += this._flag(result, `web-headers:missing-hsts:${rel}`, {
          severity: 'warning',
          file: rel,
          message: `${rel} sets response headers but no Strict-Transport-Security — first-visit MITM downgrade is still possible`,
          suggestion: 'Add `Strict-Transport-Security: max-age=31536000; includeSubDomains; preload` once HTTPS is universal.',
        });
      }
      if (!seen.xfo && !seen.frameAncestors) {
        issues += this._flag(result, `web-headers:missing-frame-options:${rel}`, {
          severity: 'warning',
          file: rel,
          message: `${rel} sets response headers but no X-Frame-Options and no CSP frame-ancestors — clickjacking surface`,
          suggestion: 'Add `X-Frame-Options: DENY` (or `SAMEORIGIN`), and `frame-ancestors \'none\'` in CSP.',
        });
      }
      if (!seen.nosniff) {
        issues += this._flag(result, `web-headers:missing-nosniff:${rel}`, {
          severity: 'info',
          file: rel,
          message: `${rel} sets response headers but no X-Content-Type-Options — legacy browsers may still MIME-sniff`,
          suggestion: 'Add `X-Content-Type-Options: nosniff`.',
        });
      }
    }

    return issues;
  }

  _flag(result, name, details) {
    result.addCheck(name, false, details);
    return 1;
  }
}

module.exports = WebHeadersModule;
module.exports.liveHeaderChecks = liveHeaderChecks;
