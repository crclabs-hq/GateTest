'use strict';
/**
 * .gatetestignore — user-facing suppression for findings.
 *
 * A repo-root .gatetestignore lets a team silence noise WITHOUT weakening the
 * gate globally. Suppressed findings are excluded from the block decision AND
 * the soft/warning counts, but stay visible in a "suppressed" list so nothing
 * is hidden — the difference between "we don't block on this" and "we pretend
 * it isn't there."
 *
 * Grammar (one rule per line, # comments and blank lines ignored):
 *   module:rule          suppress a specific rule in a module
 *   module:*  OR  module suppress an entire module
 *   *:rule               suppress a rule across all modules
 *   module:rule@glob     suppress only in files matching the glob
 *   module:a:b  OR  a:b:c  a rule id that itself contains colons (ignore-rule-id.js)
 *   path/glob/**         suppress any finding whose file matches the glob
 *
 * Any rule may end with a mute expiry and a reason (GT-C.15):
 *   module:rule@glob until=2027-01-31 reason="vendored, tracked in #42"
 * `until=YYYY-MM-DD` is inclusive (UTC). Once the day has passed the line stops
 * suppressing, the finding reappears, and usage() says the mute expired. A line
 * with no `until` never expires. An unreadable date makes the line match NOTHING
 * and is returned in `warnings`. `reason` is carried on the rule for reports.
 *
 * A line that does not parse into a valid, non-empty pattern (`[[[`, `:::`,
 * `@@@`, `*:*:*@`) matches NOTHING and is returned in `warnings`
 * (`{file, line, text, reason}`) so every reporter can say the line did
 * nothing — an empty token must never mean "everything" (Doctrine #1).
 *
 * Matching is case-insensitive on module/rule; globs use a bounded matcher, no
 * regular expression (`*` = any non-slash run, `**` = any run incl. slashes, `?` = one
 * non-slash char; a whole-segment double-star followed by a slash also matches zero directories, as in gitignore). A glob longer than 1,024 characters is not applied and is
 * returned in `warnings`.
 * Pure — no I/O beyond the single file read in load(); parse() takes text.
 */

const fs = require('fs');
const path = require('path');
const { toPosix } = require('./repo-path');
const { compileIgnoreGlob, MAX_PATTERN } = require('./glob-match');
const { normToken: _normToken, parseSegmentedRule, segmentedRuleMatches } = require('./ignore-rule-id');

const IGNORE_FILENAME = '.gatetestignore';

/**
 * Compile an ignore glob without ever building a regular expression from its text (a line
 * from the scanned repo: `a*a*a*a*b` stalled the regex engine). The matcher is
 * glob-match.js `compileIgnoreGlob`, bounded by pattern length x path length.
 */
const MAX_GLOBSTAR_VARIANTS = 6;

/**
 * The glob and its zero-directory forms. gitignore lets a whole-segment `**` followed by `/`
 * match zero directories (`**\/x/**` selects `x/a.js` at the root, `a/**\/b` selects `a/b`), but the
 * bounded matcher's `**` is "any run" and needs the surrounding slashes, so each such segment is
 * also tried dropped. Segments, not substrings: `a**\/b`, `***\/b` and a trailing `/**` are left alone.
 */
function _globVariants(glob) {
  const segs = String(glob).split('/');
  const idx = [];
  for (let i = 0; i < segs.length - 1; i += 1) if (segs[i] === '**') idx.push(i);
  if (!idx.length) return { variants: [glob], tooMany: false };
  if (idx.length > MAX_GLOBSTAR_VARIANTS) return { variants: [glob], tooMany: true };
  const out = [];
  for (let mask = 0; mask < (1 << idx.length); mask += 1) {
    const drop = new Set(idx.filter((_, b) => mask & (1 << b)));
    const kept = segs.filter((_, i) => !drop.has(i)).join('/');
    if (kept) out.push(kept);
  }
  return { variants: out, tooMany: false };
}

/** An ignore glob compiled to `{ test, capped, capReason }`: matches when the glob or any zero-directory form does. */
function _compileGlob(glob) {
  const { variants, tooMany } = _globVariants(glob);
  const compiled = variants.map((v) => compileIgnoreGlob(v));
  const long = compiled.some((c) => c.capped);
  return {
    capped: long || tooMany,
    capReason: long ? `pattern is longer than ${MAX_PATTERN.toLocaleString('en-US')} characters and was not applied` : `pattern has more than ${MAX_GLOBSTAR_VARIANTS} "**/" segments and was not applied`,
    test(p, budget) { return compiled.some((c) => c.test(p, budget)); },
  };
}

function _normPath(p) {
  return typeof p === 'string' ? toPosix(p) : '';
}

/**
 * A check name without its file and line, as normalised segments: the same cut as
 * finding-registry.js `ruleKeyOf` (stop at the first later segment that looks like a path or a number).
 */
function _identitySegments(key) {
  const out = [];
  for (const seg of String(key || '').split(':')) {
    if (out.length && (/[\\/]/.test(seg) || /^\d+$/.test(seg) || /\.[a-z0-9]{1,5}$/i.test(seg))) break;
    out.push(_normToken(seg));
  }
  return out;
}

function _sameSegments(a, b) {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

let _modTokens = null;
/** The registered module names, folded like every other token. Lazy: the registry is not loaded until a line needs it. */
function _knownModuleTokens() {
  if (!_modTokens) {
    try { _modTokens = new Set(Object.keys(require('./registry').BUILT_IN_MODULES).map(_normToken)); } catch { _modTokens = new Set(); }
  }
  return _modTokens;
}

/**
 * Where the `@glob` scope starts: the first `@` that is not the first character of a
 * colon-separated segment. A rule key can carry a scoped package name
 * (`supply-chain:typosquat:@types/node`), and that `@` belongs to the key.
 */
function _scopeAt(line) {
  for (let i = 1; i < line.length; i++) {
    if (line[i] === '@' && line[i - 1] !== ':') return i;
  }
  return -1;
}

/**
 * Turn ONE ignore line into a rule, or say why it is not one.
 *
 * Doctrine #1: a line that does not parse into a valid, non-empty pattern must
 * never match anything. Before 2026-10-21 `[[[`, `:::`, `@@@` and `*:*:*@`
 * all normalised to an EMPTY module token, and an empty module matched every
 * finding — a BLOCKED scan printed PASSED with nothing said.
 *
 * @param {string} line  trimmed, non-empty, not a comment
 * @returns {{rule: object}|{reason: string}}
 */
function _parseLine(line) {
  // Split off an optional @glob file scope. `@` at index 0 is not a scope
  // separator (nothing would be scoped), so it falls through to the body.
  let body = line;
  let fileGlob = null;
  const at = _scopeAt(line);
  if (at > 0) { body = line.slice(0, at).trim(); fileGlob = line.slice(at + 1).trim(); }
  if (fileGlob === '') return { reason: 'empty file glob after "@"' };

  if (body.includes(':')) {
    const parts = body.split(':');
    if (parts.length > 2) {
      // A rule id with colons of its own (`taint:sink:redirect`): ignore-rule-id.js.
      const seg = parseSegmentedRule(body);
      if (seg.reason) return { reason: seg.reason };
      return { rule: { kind: 'moduleRule', module: null, rule: null, segmented: seg, fileRe: fileGlob ? _compileGlob(fileGlob) : null } };
    }
    const module = _normToken(parts[0].trim());
    const rule = _normToken(parts[1].trim());
    if (module === '') return { reason: 'no module name before ":"' };
    // `yaml:tabs` where `yaml` is no module is a rule id as the report printed it, not a
    // module named wrongly: read it as one (the usage report says if it then matched nothing).
    if (module !== '*' && rule !== '' && rule !== '*' && !_knownModuleTokens().has(module)) {
      const seg = parseSegmentedRule(body);
      if (!seg.reason) return { rule: { kind: 'moduleRule', module: null, segmented: seg, asRuleId: true, headModule: module, rule, fileRe: fileGlob ? _compileGlob(fileGlob) : null } };
    }
    return {
      rule: {
        kind: 'moduleRule',
        module: module === '*' ? null : module,
        rule: rule === '*' || rule === '' ? null : rule,
        fileRe: fileGlob ? _compileGlob(fileGlob) : null,
      },
    };
  }
  if (body.includes('/') || body.includes('*') || /\.[a-z0-9]+$/i.test(body)) {
    // bare path/glob form
    return { rule: { kind: 'path', fileRe: _compileGlob(body) } };
  }
  // bare word → whole module. It must name one: a token with no letters or
  // digits (`[[[`, `@@@`) names nothing, and "nothing" must not mean "all".
  const module = _normToken(body);
  if (module === '') return { reason: 'does not name a module, rule or path' };
  return { rule: { kind: 'moduleRule', module, rule: null, fileRe: fileGlob ? _compileGlob(fileGlob) : null } };
}

/** A glob over the matcher's bound is not a rule: findings stay visible (the safe direction for a gate), and it is reported. */
function _overCap(rule) {
  return !!(rule.fileRe && rule.fileRe.capped);
}

function _capReason(rule) {
  return rule.fileRe.capReason;
}

function _clip(text) {
  return text.length > 80 ? `${text.slice(0, 80)}...` : text;
}

/**
 * Split the optional trailing `until=DATE` / `reason="text"` mute options off a line.
 * Only a token preceded by whitespace counts, so a glob or rule id is never cut.
 * @returns {{body:string, until:(string|null), reason:(string|null), error:(string|null)}}
 */
function _splitMute(line) {
  let body = line;
  let until = null;
  let reason = null;
  let error = null;
  for (let n = 0; n < 2; n++) {
    const q = /\s+reason=(?:"([^"]*)"|(\S*))\s*$/.exec(body);
    if (q) { reason = q[1] !== undefined ? q[1] : q[2]; body = body.slice(0, q.index); continue; }
    const u = /\s+until=(\S*)\s*$/.exec(body);
    if (u) { until = u[1]; body = body.slice(0, u.index); continue; }
    break;
  }
  body = body.trim();
  let expiresMs = null;
  if (until !== null) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(until);
    const d = m ? new Date(Date.UTC(+m[1], +m[2] - 1, +m[3])) : null;
    if (!d || d.getUTCFullYear() !== +m[1] || d.getUTCMonth() !== +m[2] - 1 || d.getUTCDate() !== +m[3]) {
      error = `unreadable mute expiry "until=${until}" (expected YYYY-MM-DD)`;
    } else expiresMs = d.getTime() + 86400000; // valid through the end of that UTC day
  }
  return { body, until, reason, expiresMs, error };
}

/** A line is expired once `now` is past the end of its `until` day. */
function _isExpired(rule, now) {
  return !!(rule.mute && rule.mute.expiresMs !== null && now >= rule.mute.expiresMs);
}

/** Parse ignore lines into rules + warnings.
 * @param {{text:string, file:string, line:number}[]} entries
 */
function _parseEntries(entries) {
  const rules = [];
  const warnings = [];
  for (const { text, file, line } of entries) {
    const trimmed = text.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const opt = _splitMute(trimmed);
    const parsed = opt.error ? { reason: opt.error } : _parseLine(opt.body);
    if (parsed.rule && (opt.until !== null || opt.reason !== null)) {
      parsed.rule.mute = { until: opt.until, reason: opt.reason, expiresMs: opt.expiresMs, spec: opt.body };
    }
    if (parsed.rule) parsed.rule.source = { file, line, text: _clip(trimmed) };
    if (parsed.rule && _overCap(parsed.rule)) {
      warnings.push({ file, line, text: _clip(trimmed), reason: _capReason(parsed.rule) });
    } else if (parsed.rule) rules.push(parsed.rule);
    else warnings.push({ file, line, text: trimmed, reason: parsed.reason });
  }
  return { rules, warnings };
}

/**
 * Parse .gatetestignore text into a matcher.
 * @param {string} text
 * @param {{file?:string}} [opts] — names the source in warnings
 * @returns {{ matches: (f: {module?:string, ruleKey?:string, name?:string, file?:string}) => boolean,
 *             rules: object[], warnings: {file:string,line:number,text:string,reason:string}[],
 *             isEmpty: boolean }}
 */
function parse(text, opts) {
  const file = (opts && opts.file) || IGNORE_FILENAME;
  const entries = String(text || '').split(/\r?\n/).map((t, i) => ({ text: t, file, line: i + 1 }));
  return _buildMatcher(_parseEntries(entries), opts && opts.now);
}

function _buildMatcher({ rules, warnings }, nowOpt) {
  const hits = new Set();
  const expiredHits = new Set();
  const now = typeof nowOpt === 'number' ? nowOpt : (nowOpt instanceof Date ? nowOpt.getTime() : Date.now());

  function ruleKeyMatches(rule, finding, mod) {
    // A finding's rule identity is its ruleKey (may be "module:rule") or name.
    const key = String(finding.ruleKey || finding.name || '').toLowerCase();
    if (!rule) return true;
    // Match the tail after a colon or the whole key. Check names often carry
    // trailing file:line segments (`hardcoded-url:localhost:src/x.ts:12`), so
    // also try the segment right after the module prefix.
    const segments = key.split(':');
    const candidates = new Set([
      _normToken(key),
      _normToken(key.includes(':') ? key.slice(key.indexOf(':') + 1) : key),
    ]);
    if (segments.length >= 2) candidates.add(_normToken(segments[1]));
    // A check named without a module prefix (`syntax-scan`) is printed as that one word:
    // it matches a check whose WHOLE id is that word, never the head of a longer id.
    const id = _identitySegments(key);
    // A check named for its module (`secrets` + a file) is the module's own, not a rule: only a bare name counts.
    if (id.length === 1 && (id[0] !== mod || !key.includes(':'))) candidates.add(id[0]);
    return candidates.has(rule);
  }

  /**
   * Which KIND of rule silenced this finding: 'moduleRule', 'path', or null.
   *
   * The distinction matters to the noise model. `hardcodedUrl:localhost` is
   * the user saying "this module's rule is wrong about my repo" — a genuine
   * accuracy signal. `benchmarks/bench-target/**` is the user saying "this
   * DIRECTORY is not real code" — it says nothing at all about any module.
   *
   * Counting path globs as module dismissals made GateTest down-weight
   * accurate modules for firing inside a deliberately-bad fixture corpus:
   * on this repo, 5 ignore lines softened 555 findings across `secrets`,
   * `codeQuality`, `deadCode` and more, purely because two of those lines
   * were directory excludes (found 2026-07-28).
   */
  function matchKind(finding, wantExpired) {
    if (!finding) return null;
    const mod = _normToken(finding.module);
    const file = _normPath(finding.file || finding.filePath);
    let kind = null;
    // Every rule is tried (not first-hit) so `hits` can say which lines did
    // something this run; the answer is still the first matching kind.
    // An expired mute never suppresses; it is remembered (expiredHits) so usage() can say it expired.
    // With wantExpired the walk instead returns the first EXPIRED line that would have matched.
    const take = (r, k) => {
      if (_isExpired(r, now)) { expiredHits.add(r); if (wantExpired && !kind) kind = r; return; }
      if (wantExpired) return;
      hits.add(r); kind = kind || k;
    };
    for (const r of rules) {
      if (r.kind === 'path') {
        if (file && r.fileRe.test(file)) take(r, 'path');
        continue;
      }
      // moduleRule
      if (r.module && r.module !== mod) continue;
      if (r.asRuleId) {
        // `head:rest`, head no registered module. Read as `module:rule` when the head is the finding's own
        // module (a module the registry does not list); otherwise it names one whole rule id, never the
        // start of a longer one.
        const ok = r.headModule === mod
          ? ruleKeyMatches(r.rule, finding, mod)
          : _sameSegments(r.segmented.segments, _identitySegments(finding.ruleKey || finding.name));
        if (!ok) continue;
      } else if (r.segmented && !segmentedRuleMatches(r.segmented, mod, finding.ruleKey || finding.name)) continue;
      if (!r.segmented && !ruleKeyMatches(r.rule, finding, mod)) continue;
      if (r.fileRe && !(file && r.fileRe.test(file))) continue;
      take(r, 'moduleRule');
    }
    return kind;
  }

  const matches = (finding) => matchKind(finding) !== null;

  /** The note for a finding whose mute has expired (it is NOT suppressed), or null. */
  function expiredNote(finding) {
    const r = matchKind(finding, true);
    if (!r) return null;
    const why = r.mute.reason ? ` (reason was: ${r.mute.reason})` : '';
    return `mute expired on ${r.mute.until}${why}: ${r.source.file} line ${r.source.line}`;
  }

  /**
   * What the lines did in THIS run, in three states (Doctrine #1/#6):
   *   applied    matched at least one finding;
   *   dead       could have matched and did not: its module ran AND its path
   *              glob matches a file that was actually read (listed in
   *              `warnings`);
   *   not judged could not have matched this run: its module did not run, no
   *              read file is under its glob, the read-file set is unknown, or
   *              it names a rule with no module (no inventory says which
   *              module emits it). Listed in `notJudged`, never called dead.
   * `knownModules` (normalised tokens) lets a misspelt module be named as
   * such; `ranModules` the modules that ran; `filesRead` a Map of module
   * (normalised) to the Set of repo-relative paths that module read, or null
   * when unknown.
   */
  function usage(knownModules, ranModules, filesRead) {
    const extra = [];
    const notJudged = [];
    // A module-scoped line is judged on what THAT module read; a module-less path line on the union.
    const anyRead = (re, mod) => {
      if (!(filesRead instanceof Map)) return false;
      const sets = mod ? [filesRead.get(mod)] : [...filesRead.values()];
      return sets.some((set) => set instanceof Set && [...set].some((f) => re.test(f)));
    };
    for (const r of rules) {
      if (!r.source) continue;
      if (hits.has(r)) continue;
      if (_isExpired(r, now)) {
        const shown = expiredHits.has(r) ? 'its findings are visible again' : 'it suppresses nothing';
        extra.push({ ...r.source, reason: `mute expired on ${r.mute.until} — ${shown}` });
        continue;
      }
      const unknown = r.module && knownModules && !knownModules.has(r.module);
      if (unknown) { extra.push({ ...r.source, reason: `unknown module "${r.module}" — it suppresses nothing` }); continue; }
      if (r.asRuleId) { extra.push({ ...r.source, reason: `unknown module "${r.segmented.segments[0]}" — read as a rule id it matched no finding in this run, so it suppresses nothing` }); continue; }
      let why = null;
      if (r.kind !== 'path' && !r.module) why = 'no module is named, so it cannot be told whether a module that emits the rule ran';
      else if (r.module && (!ranModules || !ranModules.has(r.module))) why = `module "${r.module}" did not run`;
      else if (r.fileRe && !anyRead(r.fileRe, r.module)) why = filesRead instanceof Map ? (r.module ? `module "${r.module}" read no file under its path in this run` : 'no file under its path was read in this run') : 'the files read in this run are not known';
      if (why) notJudged.push({ ...r.source, reason: `not judged: ${why}` });
      else extra.push({ ...r.source, reason: 'matched no finding in this run' });
    }
    const all = [...warnings, ...extra];
    // The same lines, named for what a reader needs: line number, reason, and that they had no effect.
    const notApplied = all.map((w) => ({ file: w.file, line: w.line, text: w.text, reason: w.reason, effect: 'none' }));
    return { lines: rules.length + warnings.length, applied: hits.size, warnings: all, notApplied, notJudged };
  }

  const isExpired = (rule) => _isExpired(rule, now);
  return { matches, matchKind, expiredNote, usage, isExpired, rules, warnings, isEmpty: rules.length === 0 };
}

/**
 * Load + parse the .gatetestignore at a project root, merged with any lines
 * from `.gatetest.json`'s `ignore` array (`config.ignore`, KI #112 G4).
 *
 * One suppressor, one parser: `.gatetest.json`'s `ignore` key is not a
 * second matcher with its own semantics — it is the same line syntax as
 * `.gatetestignore` (`module:rule`, `module`, `*:rule`, `module:rule@glob`,
 * `path/glob/**`), fed through this same `parse()`. Before this fix the CLI
 * silently accepted the key and read it never — the JSON config editor a
 * customer already has (their build tooling can template `.gatetest.json`;
 * a second, hand-appended `.gatetestignore` file is a step they often skip)
 * had no effect at all (Bible Forbidden #16: never silently fail).
 *
 * Returns an empty matcher when both are absent/unreadable. Never throws.
 * @param {string} projectRoot
 * @param {string[]} [extraLines] — additional suppression lines (from
 *   `.gatetest.json`'s `ignore` array), applied IN ADDITION to the file.
 */
function load(projectRoot, extraLines, opts) {
  let text = '';
  try {
    text = fs.readFileSync(path.join(projectRoot || process.cwd(), IGNORE_FILENAME), 'utf-8');
  } catch { /* error-ok — no .gatetestignore file: the config array may still supply rules */ }

  // Each line keeps its origin so a warning can say WHERE the bad line is:
  // the file and line number, or the `ignore` array's 1-based index.
  const entries = text.split(/\r?\n/).map((t, i) => ({ text: t, file: IGNORE_FILENAME, line: i + 1 }));
  if (Array.isArray(extraLines)) {
    extraLines.forEach((l, i) => {
      if (typeof l === 'string' && l.trim()) entries.push({ text: l, file: '.gatetest.json', line: i + 1 });
    });
  }
  return _buildMatcher(_parseEntries(entries), opts && opts.now);
}

/**
 * The exact .gatetestignore line that silences ONE finding — and nothing
 * broader than it has to be.
 *
 * The Fifty, move 25: when a developer decides a finding is wrong, the cost
 * of silencing it is the difference between a shrug and a rip-out. Reporters
 * print this beside the finding; the PR comment offers it as the
 * `@gatetest ignore …` reply. Most specific first, and every candidate is
 * checked against the real matcher before it is offered, so the line shown
 * is one that actually works:
 *
 *   module:rule@file   the rule, in this file only
 *   module:rule        the rule everywhere
 *   module@file        the whole module, in this file only (rule is path-shaped)
 *   module             the whole module
 *
 * @param {{module?:string, name?:string, ruleKey?:string, file?:string}} finding
 * @returns {string|null}
 */
function suggestLine(finding) {
  if (!finding || !finding.module) return null;
  const mod = String(finding.module);
  const file = _normPath(finding.file || finding.filePath) || null;

  // The rule segment right after the module prefix — the same segment the
  // matcher tries (`ruleKeyMatches`), so anything finer would not match. A
  // path-shaped segment (`secrets:src/x.js`) is not a rule.
  const key = String(finding.ruleKey || finding.name || '');
  const segs = key.split(':');
  const first = segs.length > 1 && _normToken(segs[0]) === _normToken(mod) ? 1 : 0;
  const seg = segs[first] || '';
  const pathLike = /[\\/]/.test(seg) || /^\d+$/.test(seg) || /\.[a-z0-9]{1,5}$/i.test(seg) || seg === '';
  const rule = segs.length > first && !pathLike && _normToken(seg) !== _normToken(mod) ? seg : null;

  const candidates = [];
  if (rule && file) candidates.push(`${mod}:${rule}@${file}`);
  if (rule) candidates.push(`${mod}:${rule}`);
  if (file) candidates.push(`${mod}@${file}`);
  candidates.push(mod);
  const probe = { module: mod, ruleKey: finding.ruleKey, name: finding.name, file };
  for (const line of candidates) {
    if (parse(line).matches(probe)) return line;
  }
  return null;
}

/** The sentence for a line the run could not judge: said apart from a dead line. */
function formatNotJudged(w) {
  return `${w.file} line ${w.line} ${w.reason} — it may still be live: ${w.text}`;
}

/**
 * The one sentence every reporter prints for a line that did nothing.
 * @param {{file:string,line:number,text:string,reason:string}} w
 */
function formatWarning(w) {
  return `${w.file} line ${w.line} ignored (${w.reason}) — it suppresses nothing: ${w.text}`;
}

// The inline spelling of the ignore line (other tools' markers): its one table
// lives in foreign-markers.js and is re-exported here, the ignore line's home.
const foreign = require('./foreign-markers');

module.exports = { parse, load, suggestLine, splitMute: _splitMute, normToken: _normToken, formatWarning, formatNotJudged, IGNORE_FILENAME, foreign };
