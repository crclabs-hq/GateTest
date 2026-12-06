'use strict';
/**
 * Canonical `.gatetestignore` printed rule-key matcher and `ignoreFile.notApplied`
 * diagnostic verifier (GT-F.238 / KI 193).
 *
 * Accepts scoped npm packages holding `@`, one-word check names, rule IDs behind
 * non-module heads, and `module:rule[:path]` forms with optional exact-path or
 * glob scoping. Every non-comment line that matches zero findings or fails
 * validation is reported in `notApplied` so typos never pass silently.
 */

const fs = require('fs');
const { toPosix } = require('./repo-path');
const { compileIgnoreGlob, newBudget } = require('./glob-match');

const VALID_KINDS = new Set(['entry', 'comment', 'blank', 'malformed']);
const SCOPED_PKG_RE = /^@[a-z0-9._-]+\/[a-z0-9._-]+$/i;
const VALID_SEG_RE = /^[a-z0-9@./_-]+$/i;
const HAS_ALNUM_RE = /[a-z0-9]/i;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DIGITS_RE = /^\d+$/;
const EXT_RE = /\.[a-z0-9]{1,6}$/i;

const normPath = (p) => (typeof p === 'string' ? toPosix(p).trim().replace(/^\.\//, '') : '');
const isScopedPkg = (seg) => SCOPED_PKG_RE.test(seg);
const isPlainObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const sameSegments = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);

function normSegment(seg) {
  const s = String(seg || '').trim().toLowerCase();
  return SCOPED_PKG_RE.test(s) ? s : s.replace(/[-_]/g, '');
}

function isPathSegment(seg) {
  return Boolean(seg) && !isScopedPkg(seg) && (/[\\/]/.test(seg) || EXT_RE.test(seg));
}

function isValidRuleSegment(seg) {
  if (seg === '*') return true;
  if (!VALID_SEG_RE.test(seg) || !HAS_ALNUM_RE.test(seg)) return false;
  return seg.includes('@') ? isScopedPkg(seg) : true;
}

function scopeAt(token) {
  for (let i = 1; i < token.length; i += 1) {
    if (token[i] === '@' && token[i - 1] !== ':') return i;
  }
  return -1;
}

function splitEmbeddedLocation(rawParts, strict) {
  let pathIdx = -1;
  for (let i = 1; i < rawParts.length; i += 1) {
    if (isPathSegment(rawParts[i])) { pathIdx = i; break; }
  }
  if (pathIdx <= 0) return { idRaw: rawParts, embeddedPath: null, embeddedLine: null };
  const embeddedPath = normPath(rawParts[pathIdx]);
  let embeddedLine = null;
  if (pathIdx === rawParts.length - 2 && DIGITS_RE.test(rawParts[pathIdx + 1])) {
    embeddedLine = Number(rawParts[pathIdx + 1]);
  } else if (strict && pathIdx !== rawParts.length - 1) {
    return { error: 'invalid_embedded_location' };
  }
  return { idRaw: rawParts.slice(0, pathIdx), embeddedPath, embeddedLine };
}

function splitKeyAndGlob(trimmed) {
  const parts = trimmed.replace(/\s+#.*$/, '').trim().split(/\s+/);
  if (parts.length > 2) return { error: 'unexpected_extra_tokens' };
  if (parts.length === 2) {
    return scopeAt(parts[0]) > 0 ? { error: 'multiple_path_scopes' } : { ruleKey: parts[0], rawGlob: parts[1] };
  }
  const at = scopeAt(parts[0]);
  if (at > 0) {
    const rawGlob = parts[0].slice(at + 1);
    return rawGlob ? { ruleKey: parts[0].slice(0, at), rawGlob } : { error: 'empty_path_glob' };
  }
  return { ruleKey: parts[0], rawGlob: null };
}

function validateWildcards(rawParts) {
  const wildcardModule = rawParts[0] === '*';
  const wildcardRule = rawParts.length === 2 && rawParts[1] === '*' && !wildcardModule;
  if (rawParts.length === 1 && wildcardModule) return { error: 'invalid_wildcard_position' };
  for (let i = 0; i < rawParts.length; i += 1) {
    if (!rawParts[i].includes('*')) continue;
    if (!(i === 0 && wildcardModule && rawParts.length >= 2) && !(i === 1 && wildcardRule)) {
      return { error: 'invalid_wildcard_position' };
    }
  }
  return { wildcardModule, wildcardRule };
}

function extractRuleStructure(ruleKey) {
  const rawParts = ruleKey.split(':');
  if (rawParts.some((p) => p === '')) return { error: 'empty_rule_segment' };
  if (rawParts.some((p) => !isValidRuleSegment(p))) return { error: 'invalid_rule_key' };
  const wc = validateWildcards(rawParts);
  if (wc.error) return wc;

  const loc = splitEmbeddedLocation(rawParts, true);
  if (loc.error) return loc;
  const { idRaw, embeddedPath, embeddedLine } = loc;
  const keyShape = idRaw.some(isScopedPkg) ? 'scoped_package'
    : embeddedPath ? 'module_rule_path'
    : idRaw.length === 1 ? 'one_word' : 'segmented';
  const segSource = wc.wildcardModule ? idRaw.slice(1) : wc.wildcardRule ? [idRaw[0]] : idRaw;
  return {
    segments: segSource.map(normSegment),
    wildcardModule: wc.wildcardModule,
    wildcardRule: wc.wildcardRule,
    embeddedPath,
    embeddedLine,
    keyShape,
  };
}

function malformed(line, raw, reason, ruleKey = null, pathGlob = null) {
  return { valid: false, kind: 'malformed', line, raw, ruleKey, pathGlob, reason };
}

function parseIgnoreEntry(rawLine, lineNumber = 1) {
  const line = Number.isInteger(lineNumber) && lineNumber > 0 ? lineNumber : 1;
  if (typeof rawLine !== 'string') return malformed(line, rawLine, 'invalid_line_type');
  const trimmed = rawLine.replace(/\r$/, '').trim();
  if (!trimmed) return { valid: true, kind: 'blank', line, raw: rawLine, ruleKey: null, pathGlob: null };
  if (trimmed.startsWith('#')) return { valid: true, kind: 'comment', line, raw: rawLine, ruleKey: null, pathGlob: null };

  const split = splitKeyAndGlob(trimmed);
  if (split.error) return malformed(line, rawLine, split.error);
  const parsed = extractRuleStructure(split.ruleKey);
  if (parsed.error) return malformed(line, rawLine, parsed.error, split.ruleKey, split.rawGlob);

  let pathGlob = null;
  let pathMatcher = null;
  if (split.rawGlob !== null) {
    if (CTRL_CHAR_RE.test(split.rawGlob)) return malformed(line, rawLine, 'invalid_path_glob', split.ruleKey, split.rawGlob);
    pathGlob = normPath(split.rawGlob);
    if (!pathGlob) return malformed(line, rawLine, 'empty_path_glob', split.ruleKey, null);
    pathMatcher = compileIgnoreGlob(pathGlob);
    if (pathMatcher.capped) return malformed(line, rawLine, 'path_glob_too_long', split.ruleKey, pathGlob);
  }
  return { valid: true, kind: 'entry', line, raw: rawLine, ruleKey: split.ruleKey, pathGlob, ...parsed, pathMatcher };
}

function parseIgnoreText(text) {
  if (typeof text !== 'string') return { entries: [], status: 'not_checked', reason: 'invalid_ignore_text' };
  return { entries: text.split(/\r?\n/).map((raw, idx) => parseIgnoreEntry(raw, idx + 1)), status: 'ok' };
}

function loadIgnoreEntries(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { entries: [], status: 'not_checked', reason: 'invalid_file_path' };
  }
  try {
    return parseIgnoreText(fs.readFileSync(filePath, 'utf8'));
  } catch (err) {
    return { entries: [], status: 'not_checked', reason: (err && err.code) || 'unreadable_ignore_file' };
  }
}

function extractFindingIdentity(finding) {
  const rawKey = String(finding.ruleKey || finding.ruleId || finding.name || '').trim();
  const { idRaw, embeddedPath, embeddedLine } = splitEmbeddedLocation(rawKey ? rawKey.split(':') : [], false);
  return {
    moduleToken: normSegment(finding.module || ''),
    idSegments: idRaw.map(normSegment).filter(Boolean),
    file: normPath(finding.file || finding.filePath || embeddedPath || ''),
    line: Number.isInteger(finding.line) ? finding.line : embeddedLine,
  };
}

function entryMatchesRule(entry, id) {
  const unprefixed = id.moduleToken && id.idSegments.length > 1 && id.idSegments[0] === id.moduleToken
    ? id.idSegments.slice(1) : null;
  if (entry.wildcardRule) return id.moduleToken !== '' && entry.segments[0] === id.moduleToken;
  if (entry.wildcardModule) {
    return sameSegments(entry.segments, id.idSegments) || (unprefixed !== null && sameSegments(entry.segments, unprefixed));
  }
  if (sameSegments(entry.segments, id.idSegments)) return true;
  if (unprefixed && sameSegments(entry.segments, unprefixed)) return true;
  if (entry.segments.length >= 2 && id.moduleToken && entry.segments[0] === id.moduleToken
    && sameSegments(entry.segments.slice(1), id.idSegments)) return true;
  return entry.segments.length === 1 && id.moduleToken !== '' && entry.segments[0] === id.moduleToken;
}

function entryMatchesScope(entry, id) {
  if (entry.embeddedPath) {
    if (!id.file || id.file.toLowerCase() !== entry.embeddedPath.toLowerCase()) return false;
    if (entry.embeddedLine !== null && id.line !== entry.embeddedLine) return false;
  }
  if (entry.pathMatcher) {
    if (!id.file) return false;
    const budget = newBudget();
    if (!entry.pathMatcher.test(id.file, budget) || budget.capped) return false;
  }
  return true;
}

function notChecked(findings, reason) {
  const activeFindings = Array.isArray(findings) ? findings.slice() : [];
  return { activeFindings, suppressedFindings: [], notApplied: [], ignoreFile: { notApplied: [] }, status: 'not_checked', reason };
}

function isValidEntryShape(e) {
  return isPlainObject(e) && VALID_KINDS.has(e.kind) && !(e.kind === 'entry' && e.valid && !Array.isArray(e.segments));
}

function collectNotApplied(entries, matchCounts) {
  const notApplied = [];
  for (const entry of entries) {
    if (entry.kind === 'comment' || entry.kind === 'blank') continue;
    if (!entry.valid || entry.kind === 'malformed') {
      notApplied.push({
        line: entry.line, raw: entry.raw, ruleKey: entry.ruleKey ?? null,
        pathGlob: entry.pathGlob ?? null, reason: entry.reason || 'malformed_entry',
      });
    } else if (matchCounts.get(entry) === 0) {
      notApplied.push({
        line: entry.line, raw: entry.raw, ruleKey: entry.ruleKey,
        pathGlob: entry.pathGlob, reason: 'no_matching_finding',
      });
    }
  }
  return notApplied;
}

function applyIgnoreEntries(findings, entries) {
  if (!Array.isArray(findings) || !Array.isArray(entries)) return notChecked(findings, 'invalid_inputs');
  if (findings.some((f) => !isPlainObject(f))) return notChecked(findings, 'invalid_finding');
  if (entries.some((e) => !isValidEntryShape(e))) return notChecked(findings, 'invalid_entry');

  const validEntries = entries.filter((e) => e.valid && e.kind === 'entry');
  const matchCounts = new Map(validEntries.map((e) => [e, 0]));
  const activeFindings = [];
  const suppressedFindings = [];

  for (const finding of findings) {
    const id = extractFindingIdentity(finding);
    let matched = false;
    for (const entry of validEntries) {
      if (entryMatchesRule(entry, id) && entryMatchesScope(entry, id)) {
        matchCounts.set(entry, matchCounts.get(entry) + 1);
        matched = true;
      }
    }
    (matched ? suppressedFindings : activeFindings).push(finding);
  }

  const notApplied = collectNotApplied(entries, matchCounts);
  return { activeFindings, suppressedFindings, notApplied, ignoreFile: { notApplied }, status: 'ok' };
}

module.exports = { parseIgnoreEntry, parseIgnoreText, loadIgnoreEntries, applyIgnoreEntries };
