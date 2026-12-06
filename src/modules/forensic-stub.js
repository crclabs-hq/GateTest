/**
 * Forensic Stub Module — code that looks finished and does nothing.
 *
 * Four rules, each a finding that says the code answers success without the
 * work behind it. Rule ids are `forensicStub:<id>:<file>:<line>`.
 *
 *   error: mock-fallback  A branch guarded by a MISSING config/credential
 *          (`if (!process.env.X)`, `if (!apiKey)`, `X ?? 'mock-key'`) whose
 *          body returns/assigns a mock|simulated|fake|dummy|stub value (as a
 *          WORD, not a substring) or a bare `success: true`. Quiet: the same
 *          guard that throws, answers 4xx/5xx, or returns null/false.
 *   error: hollow-route   A Next.js app-router verb export or an
 *          express-style `app|router.<verb>(path, handler)` that returns a
 *          hardcoded literal with no await and no call but the response, or
 *          carries TODO / FIXME / "not implemented", or fakes latency with a
 *          timer. Quiet: a handler that awaits a db/queue/fetch call; health
 *          and ping routes (a constant answer is their job).
 *   error: dead-ui-wire   `onClick` / `onSubmit` bound to `() => {}`,
 *          `() => null`, a local empty function, or a lone console.log.
 *          `href="#"` is owned by the links module and is not re-detected.
 *   error: drift-bypass   Repo-wide: `.only(` on describe/it/test (a focused
 *          test silently skips the rest), and scripts / workflows /
 *          package.json scripts that subtract a known-failures baseline to
 *          pass. `.skip` / `.todo` are warnings (legitimate uses exist).
 *          fake-fix-detector reports the same shapes on a DIFF; this is the
 *          whole-repo view of what is already committed.
 *   warning: command-result-discarded, success-before-deferred-effect  A stop/kill/rm
 *          command whose result is thrown away in a function that reports the
 *          outcome; an effect that only runs in a timer while the caller already
 *          says it happened (forensic-stub-outcome.js).
 *
 * NOT CHECKED, said here and in the summary check:
 *   - Swallowed errors are owned by `errorSwallow`; not re-implemented.
 *   - A handler that only sets local UI state (`onClick={() => setX(1)}`
 *     where nothing reads X) is too fuzzy to detect honestly; not built.
 *   - A route handler passed by reference (`app.get('/x', handler)`) is not
 *     followed into its definition.
 *
 * Scope: production code. Test paths come from `BaseModule._isTestPath` and
 * `HARNESS_DIR_RE` (src/core/scan-scope.js) — never a private regex. Only
 * `drift-bypass` reads tests and CI scripts, because that is where it lives.
 * Suppress a deliberate case with `// forensic-ok` on the line or the one above.
 */

const fs = require('fs');
const { marker } = require('../core/inline-markers');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { HARNESS_DIR_RE } = require('../core/scan-scope');
const { maskSource } = require('../core/source-strip');
const S = require('./forensic-stub-scan');
const { scanOutcome } = require('./forensic-stub-outcome');

const CODE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];
const CONFIG_EXTS = ['.yml', '.yaml', '.sh', '.json'];
const CI_DIR_RE = /(^|\/)(?:\.github\/workflows|\.merjax\/workflows|\.gluecron\/workflows|\.circleci|\.husky)\//; // retired-ok: compatibility workflow directory
const MARKER_RE = marker('forensic-ok', /\bforensic-ok\b/);

function lineStarts(content) {
  const starts = [0];
  for (let i = 0; i < content.length; i += 1) if (content[i] === '\n') starts.push(i + 1);
  return starts;
}

function lineOf(starts, offset) {
  let lo = 0;
  let hi = starts.length - 1;
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (starts[mid] <= offset) lo = mid; else hi = mid - 1;
  }
  return lo + 1;
}

class ForensicStubModule extends BaseModule {
  constructor() {
    super(
      'forensicStub',
      'Forensic Stub — mock fallbacks on missing config, hollow route handlers, dead UI wires, focused tests and known-failure baselines',
    );
  }

  async run(result, config) {
    const root = config.projectRoot;
    const files = this._collectFiles(root, [...CODE_EXTS, ...CONFIG_EXTS]);
    let issues = 0;
    let scanned = 0;
    this._outcome = { notChecked: 0 };
    for (const file of files) {
      const rel = repoRelative(root, file).replace(/\\/g, '/');
      const kind = this._kind(rel, path.extname(file).toLowerCase());
      if (!kind) continue;
      scanned += 1;
      issues += this._scanFile(file, rel, kind, result);
    }
    const summaryMeta = {
      severity: 'info',
      message: `Forensic stub scan: ${scanned} file(s), ${issues} issue(s). Not checked: UI handlers that only set unread local state, route handlers passed by reference; swallowed errors are errorSwallow's.${this._outcome.notChecked ? ` The outcome rules could not fully read ${this._outcome.notChecked} file(s) (unbalanced brackets or over the work budget).` : ''}`,
    };
    if (scanned === 0) {
      summaryMeta.notApplicable = true;
    } else if (this._outcome.notChecked > 0) {
      summaryMeta.notChecked = true;
      summaryMeta.partial = true;
    }
    result.addCheck('forensicStub:summary', true, summaryMeta);
  }

  /** Which scanners apply: 'code' (production), 'test', 'ci' or null. */
  _kind(rel, ext) {
    const base = rel.split('/').pop();
    if (CODE_EXTS.includes(ext)) {
      if (/\.d\.[cm]?ts$/.test(base)) return null;
      const harness = this._isTestPath(rel) || HARNESS_DIR_RE.test(rel);
      if (harness) return this._isTestPath(rel) ? 'test' : null;
      return rel.split('/').includes('scripts') ? 'script' : 'code';
    }
    if (base === 'package.json') return 'package';
    if (ext === '.json') return null;
    if (CI_DIR_RE.test(rel) || rel.split('/').includes('scripts')) return 'ci';
    return null;
  }

  _scanFile(file, rel, kind, result) {
    let content;
    try { content = fs.readFileSync(file, 'utf-8'); } catch { return 0; }
    const hits = this._hits(content, rel, kind);
    if (hits.length === 0) return 0;
    const starts = lineStarts(content);
    const lines = content.split(/\r?\n/);
    let n = 0;
    for (const h of hits) {
      const line = lineOf(starts, h.offset);
      if (MARKER_RE.test(lines[line - 1] || '') || MARKER_RE.test(lines[line - 2] || '')) continue;
      result.addCheck(`forensicStub:${h.rule}:${rel}:${line}`, false, {
        severity: h.severity || 'error',
        file: rel,
        line,
        message: h.message,
        fix: h.fix,
      });
      n += 1;
    }
    return n;
  }

  _hits(content, rel, kind) {
    if (kind === 'package') return S.scanPackageScripts(content);
    if (kind === 'ci') return S.scanBaselineBypass(content);
    const masked = maskSource(content, rel);
    if (masked.length !== content.length) return [];
    const out = [];
    if (kind === 'test') {
      if (/\.(?:only|skip|todo)\b|\bx(?:it|describe)\s*\(/.test(masked)) out.push(...S.scanFocusedTests(masked, content));
      return out;
    }
    if (kind === 'script') out.push(...S.scanBaselineBypass(content));
    if (/\bif\s*\(\s*!|process\.env/.test(masked)) out.push(...S.scanMockFallback(content, masked));
    if (S.hasRouteHint(masked)) {
      out.push(...S.scanHollowRoute(content, masked, rel));
    }
    if (/\bon(?:Click|Submit)\s*=\s*\{/.test(masked)) out.push(...S.scanDeadUiWire(masked));
    out.push(...scanOutcome(content, masked, this._outcome));
    return out;
  }
}

module.exports = ForensicStubModule;
