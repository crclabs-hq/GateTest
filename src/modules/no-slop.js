/**
 * No-Slop Module — the generated-code habits a reviewer would reject, enforced.
 *
 * Twelve rules. Rule ids are `noSlop:<id>:<file>:<line>`; severity is per rule:
 *
 *   warning: todo-marker      A real comment (never a string or JSX text) that
 *            opens with, or tags (colon / owner), an upper-case to-do, fix-me,
 *            triple-X or workaround marker, or says "implement" + "later". Quiet: the
 *            "implement" form (claudeCompliance's), tests, strings and template
 *            literals, a backtick-quoted marker, `todoList`, a sentence, Kotlin's to-do.
 *   error:   empty-body       An EXPORTED function whose body is empty or only a
 *            comment. Quiet: names with a noop segment / identity / void*, a
 *            vscode file's deactivate, default params, constructors, locals,
 *            bodiless overloads, `.d.ts`, a body or the comment above it that gives
 *            a reason (10+ chars: "intentionally empty", "no-op", "kept for").
 *   error:   fake-success     A function named for an action (validate, save,
 *            send, charge, deploy, ...) whose whole body is `return true;` or
 *            `return { success: true };` and the like. Quiet: predicates,
 *            any other statement, health probes.
 *   warning: arbitrary-value  A Tailwind bracket px/rem/em length or hex/rgb/hsl colour
 *            (`p-[13px]`; names the token when one exists), ONLY in a Tailwind repo.
 *            Quiet: vh/vw/%, calc/var/url, effects (blur, shadow), [prop:x], grids.
 *   warning: slop-gradient    A purple-to-blue gradient, or backdrop-blur over a
 *            translucent background, in one class string. Quiet: two shades of
 *            one hue, blur alone, translucent alone.
 *   warning: emoji-icon       An emoji leading a heading, button, link, list item,
 *            span, div, paragraph, label or cell, or a text node that is only
 *            emoji. Quiet: role="img" with aria-label, attribute values,
 *            strings, comments, markdown, non-emoji symbols such as a tick.
 *   warning: filler-copy      "Unlock the power of", "supercharge your", "take it
 *            to the next level" and kin in page copy (text nodes only).
 *   warning: multiple-h1      More than one <h1> in one component. Quiet: another
 *            component, a ternary's arms, separate returns, sibling <Show>/<Match>.
 *   warning: missing-state    A client component that loads data and never names
 *            a loading and/or an error state. Quiet: both present, a route
 *            directory holding loading.* and error.*, no hook calls, a fetch
 *            that only writes (POST / PUT / DELETE).
 *   warning: dep-unexplained  Diff mode: a dependency added to package.json that
 *            no commit message since the diff base names and that is not in
 *            `.gatetest.json` modules.noSlop.allowDeps.
 *   warning: invented-social-proof  Hardcoded star rows, "4.9 ... 280+ reviews", "trusted by
 *            2,000+ customers" in markup text (no-slop-proof.js). Quiet: figures from
 *            `{expressions}`, "Trusted by couples", strings, comments, tests, mocks.
 *   error:   banned-line      Diff mode: an ADDED line with a banned pattern
 *            (docs/NO-SLOP-RULES.md section 5; no-slop-diff.js).
 *
 * SEVERITY: empty-body, fake-success and banned-line are errors (the precision
 * corpus counts blocking errors only). `modules.noSlop.severity` in
 * `.gatetest.json` promotes any warning: src/core/runner.js line 1077 reads it
 * per MODULE and TestResult.addCheck applies it to every finding, errors too.
 *
 * OWNED ELSEWHERE (whole-repo views; only banned-line re-checks added lines):
 * not-implemented throws, filler Latin / coming-soon text, mock data
 * (claudeCompliance); suppression directives, `as unknown as`, any
 * (typescriptStrictness); empty catch (errorSwallow); console.log, debugger,
 * unused imports (codeQuality); mock fallbacks, hollow routes, empty onClick,
 * .only (forensicStub); secrets, hardcoded URLs, env drift; Tailwind values on a
 * live page (designSystemCompliance).
 *
 * NOT CHECKED, said in the summary: empty states; JSX inside .js files; dependency additions and banned lines (need a diff base).
 *
 * Scope: production code (`BaseModule._isTestPath`, `HARNESS_DIR_RE`; `.d.ts`
 * and `scripts/` are out). UI files are .jsx .tsx .html .vue .svelte; the UI rules
 * (4 to 9) skip design mocks (basename `mock*`, path segment `mocks`/`__mocks__`).
 * Suppress with `no-slop-ok` (`// no-slop-ok` or a JSX comment) on the line or above.
 */

const fs = require('fs');
const path = require('path');
const { repoRelative } = require('../core/repo-path');
const BaseModule = require('./base-module');
const { HARNESS_DIR_RE } = require('../core/scan-scope');
const { maskSource } = require('../core/source-strip');
const { resolveDiffBase } = require('../core/diff-base');
const Code = require('./no-slop-code');
const Ui = require('./no-slop-ui');
const Diff = require('./no-slop-diff');
const Tailwind = require('./no-slop-tailwind');
const Proof = require('./no-slop-proof');

const CODE_EXTS = ['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts'];
const MARKUP_EXTS = ['.html', '.vue', '.svelte'];
const MARKER_RE = /\bno-slop-ok\b/;
const MOCK_BASENAME_RE = /^mocks?(?:[-_.]|$)/i;
const GIT_TIMEOUT_MS = 15000;
// No marker word, no rule-1 finding: skips the line walk.
const MARKER_QUICK_RE = /TODO|FIXME|XXX|HACK|[Ii]mplement(?:ed)?\s+later/;

/** The rule ids and severities; tests pin the header above to this list. */
const RULES = [
  { id: 'todo-marker', severity: 'warning' },
  { id: 'empty-body', severity: 'error' },
  { id: 'fake-success', severity: 'error' },
  { id: 'arbitrary-value', severity: 'warning' },
  { id: 'slop-gradient', severity: 'warning' },
  { id: 'emoji-icon', severity: 'warning' },
  { id: 'filler-copy', severity: 'warning' },
  { id: 'multiple-h1', severity: 'warning' },
  { id: 'missing-state', severity: 'warning' },
  { id: 'dep-unexplained', severity: 'warning' },
  { id: 'invented-social-proof', severity: 'warning' },
  { id: 'banned-line', severity: 'error' },
];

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

/** A design mock: basename `mock*`, or a path SEGMENT named `mocks` / `__mocks__` (not a substring). */
function isMockPath(rel) {
  const dirs = rel.split('/');
  return MOCK_BASENAME_RE.test(dirs.pop()) || dirs.some((d) => d === 'mocks' || d === '__mocks__');
}

const readText = (file) => { try { return fs.readFileSync(file, 'utf-8'); } catch { return null; } };

class NoSlopModule extends BaseModule {
  constructor() {
    super(
      'noSlop',
      'No-Slop — unfinished-work markers, empty exports, fake successes, arbitrary Tailwind values, generated-UI defaults, filler copy, missing states and unexplained dependencies',
    );
  }

  async run(result, config) {
    const root = config.projectRoot;
    const files = this._collectFiles(root, [...CODE_EXTS, ...MARKUP_EXTS, '.css', '.json']);
    const ctx = { tailwind: null, files };
    let issues = 0;
    let scanned = 0;
    for (const file of files) {
      const rel = repoRelative(root, file).replace(/\\/g, '/');
      const kind = this._kind(rel, path.extname(file).toLowerCase());
      if (!kind) continue;
      scanned += 1;
      issues += this._scanFile(file, rel, kind, ctx, result);
    }
    const deps = this._checkDependencies(root, config, result);
    const banned = Diff.checkBannedLines(this, { root, config, result, marker: MARKER_RE, exts: [...CODE_EXTS, ...MARKUP_EXTS] });
    const notes = [deps.note, banned.note];
    if (ctx.tailwind === false) notes.push('arbitrary-value skipped: Tailwind not detected');
    result.addCheck('noSlop:summary', true, {
      severity: 'info',
      message: `No-slop scan: ${scanned} file(s), ${issues + deps.issues + banned.issues} issue(s). Not checked: empty states (a list that fetches but renders nothing when empty), JSX inside .js files, UI rules in design mocks (mock*, mocks/, __mocks__/)${notes.filter(Boolean).map((n) => `; ${n}`).join('')}.`,
    });
  }

  /** Which scanners apply: 'code', 'both' (.jsx/.tsx), 'markup' or null. */
  _kind(rel, ext) {
    const base = rel.split('/').pop();
    if (/\.d\.[cm]?ts$/.test(base) || rel.split('/').includes('scripts')) return null;
    if (this._isTestPath(rel) || HARNESS_DIR_RE.test(rel)) return null;
    if (ext === '.jsx' || ext === '.tsx') return 'both';
    if (CODE_EXTS.includes(ext)) return 'code';
    return MARKUP_EXTS.includes(ext) ? 'markup' : null;
  }

  _scanFile(file, rel, kind, ctx, result) {
    const content = readText(file);
    if (content === null) return 0;
    const hits = this._hits(content, file, rel, kind, ctx);
    if (hits.length === 0) return 0;
    const starts = lineStarts(content);
    const lines = content.split(/\r?\n/);
    let n = 0;
    for (const h of hits) {
      const line = h.line || lineOf(starts, h.offset);
      if (MARKER_RE.test(lines[line - 1] || '') || MARKER_RE.test(lines[line - 2] || '')) continue;
      result.addCheck(`noSlop:${h.rule}:${rel}:${line}`, false, {
        severity: h.severity,
        file: rel,
        line,
        message: h.message,
        fix: h.fix,
      });
      n += 1;
    }
    return n;
  }

  _hits(content, file, rel, kind, ctx) {
    const masked = this._mask(content, rel, kind);
    if (masked.length !== content.length) return [];
    const out = [];
    if (kind !== 'markup') out.push(...this._codeHits(content, masked));
    if (kind !== 'code' && !isMockPath(rel)) out.push(...this._uiHits(content, masked, file, kind, ctx));
    return out;
  }

  _mask(content, rel, kind) {
    if (kind === 'markup') return Ui.htmlMask(content);
    return kind === 'both' ? Ui.jsxMask(content, rel) : maskSource(content, rel);
  }

  _codeHits(content, masked) {
    const out = [];
    if (MARKER_QUICK_RE.test(content)) out.push(...Code.scanTodoMarkers(content, masked));
    out.push(...Code.scanEmptyBodies(masked, content), ...Code.scanFakeSuccess(masked));
    return out;
  }

  _uiHits(content, masked, file, kind, ctx) {
    const out = [];
    if (/class/.test(masked)) {
      if (ctx.tailwind === null && /-\[/.test(content)) Tailwind.detect(ctx, readText, Code.usesTailwind);
      out.push(...Ui.scanClassStrings(content, masked, { tailwind: ctx.tailwind === true, tokens: ctx.tokens }));
    }
    if (Ui.needsTextScan(content)) {
      const nodes = Ui.textNodes(content, masked);
      out.push(...Ui.scanEmojiIcon(nodes), ...Ui.scanFillerCopy(nodes));
    }
    if (Proof.PROOF_QUICK_RE.test(content)) out.push(...Proof.scanInventedSocialProof(content, masked, kind === 'both'));
    if (/<h1/.test(masked)) out.push(...Ui.scanMultipleH1(masked, kind === 'both'));
    if (kind === 'both') out.push(...Ui.scanMissingState(content, masked, this._hasRouteStates(file)));
    return out;
  }

  _hasRouteStates(file) {
    const dir = path.dirname(file);
    const has = (stem) => ['tsx', 'jsx'].some((e) => fs.existsSync(path.join(dir, `${stem}.${e}`)));
    return has('loading') && has('error');
  }

  _git(root, args) {
    return this._execFile('git', args, { cwd: root, timeout: GIT_TIMEOUT_MS });
  }

  /** Rule 10. Returns `{ issues, note }`; `note` is the "not checked" clause, or ''. */
  _checkDependencies(root, config, result) {
    const mc = config.getModuleConfig ? config.getModuleConfig('noSlop') || {} : {};
    const ro = config._runnerOptions || {};
    const base = resolveDiffBase({ projectRoot: root, explicit: ro.against, incrementalSince: ro.incrementalSince, hosted: this.hosted === true });
    if (!base) return { issues: 0, note: 'dependency additions not checked: no diff base' };
    const changed = this._git(root, ['diff', '--name-status', '--relative', base.mergeBase, '--', '.']);
    const log = this._git(root, ['log', `${base.mergeBase}..HEAD`, '--format=%B']);
    if (changed.exitCode !== 0 || log.exitCode !== 0) {
      return { issues: 0, note: 'dependency additions not checked: git could not read the diff' };
    }
    const allow = Array.isArray(mc.allowDeps) ? mc.allowDeps.map(String) : [];
    let issues = 0;
    let unread = 0;
    for (const entry of this._changedManifests(changed.stdout)) {
      const added = this._addedIn(root, base, entry);
      if (added === null) { unread += 1; continue; }
      issues += this._reportDeps(root, entry.rel, added, { log: log.stdout, allow, base, result });
    }
    return { issues, note: unread ? `dependency additions not checked in ${unread} package.json file(s) git could not read` : '' };
  }

  _changedManifests(nameStatus) {
    const out = [];
    for (const line of nameStatus.split(/\r?\n/)) {
      const [status, rel] = line.split('\t');
      if (!rel || path.basename(rel) !== 'package.json' || !/^[AM]/.test(status)) continue;
      if (rel.split('/').includes('node_modules') || this._isTestPath(rel) || HARNESS_DIR_RE.test(rel)) continue;
      out.push({ rel, added: status[0] === 'A' });
    }
    return out.slice(0, 25);
  }

  /** Dependency names `entry` adds against the base, or null when git could not read it. */
  _addedIn(root, base, entry) {
    const nowText = readText(path.join(root, entry.rel));
    const now = nowText === null ? null : Code.parseJson(nowText);
    if (!now) return null;
    if (entry.added) return Code.addedDependencies(null, now);
    const before = this._git(root, ['show', `${base.mergeBase}:./${entry.rel}`]);
    const then = before.exitCode === 0 ? Code.parseJson(before.stdout) : null;
    return then ? Code.addedDependencies(then, now) : null;
  }

  _reportDeps(root, rel, added, { log, allow, base, result }) {
    const text = readText(path.join(root, rel)) || '';
    const starts = lineStarts(text);
    let n = 0;
    for (const name of added) {
      if (allow.includes(name) || Code.mentionedIn(name, log)) continue;
      const at = text.indexOf(`"${name}"`);
      const line = at < 0 ? 1 : lineOf(starts, at);
      result.addCheck(`noSlop:dep-unexplained:${rel}:${line}`, false, {
        severity: 'warning',
        file: rel,
        line,
        message: `Dependency "${name}" was added but no commit since ${base.ref} names it`,
        fix: 'Say why it is needed in the commit message, or list it in .gatetest.json modules.noSlop.allowDeps.',
      });
      n += 1;
    }
    return n;
  }
}

module.exports = NoSlopModule;
module.exports.RULES = RULES;
