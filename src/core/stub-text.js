'use strict';
/**
 * stubText: user-visible placeholder text that shipped.
 *
 * "Coming soon", "not implemented", "TODO", "lorem ipsum" and "placeholder"
 * sitting in a JSX text node, an HTTP response body or an LLM prompt string.
 * The existing stub rule catches `throw new Error("not implemented")`; this
 * catches the same unfinished work when it reaches a person (or a model)
 * instead of a stack trace. Tallrig carried 62 such sites on 2026-10-31 and
 * the scan found none (issue ccantynz/gatetest#17804).
 *
 * Pure function over a file's raw and masked lines (src/core/source-strip.js
 * is the one masker); claude-compliance owns the file walk, the test / docs
 * exclusions and the finding. A phrase inside a comment or a regex literal is
 * never reported. The ratchet is the repo baseline (`gatetest --baseline`,
 * src/core/baseline.js): known sites are grandfathered, a new one blocks.
 */

const { literalKindAt } = require('./source-strip');

const PHRASE_CI = /\b(?:coming\s+soon|not\s+(?:yet\s+)?implemented|lorem\s+ipsum|placeholder)\b/i;
const TODO_CS = /\bTODO\b/;
// A prompt that tells a model to "use a placeholder" is an instruction, not unfinished work.
const PROMPT_PLACEHOLDER_OK = /\bplaceholder\b(?!\s+(?:prompt|text|content)\b)/i;

const JSX_EXTS = new Set(['.jsx', '.tsx', '.js', '.mjs']);
const JSX_TEXT_RE = /(?<=>)([^<>{}]+)(?=<)/g;
const RESPONSE_RE = /\b(?:res|response|reply|ctx|c)\s*\.\s*(?:send|json|end|write)\s*\(|\b(?:Next)?Response(?:\.json)?\s*\(|\bjson\s*\(\s*\{|\bsendResponse\s*\(/;
const PROMPT_KEY_RE = /[Pp]rompt\b|[Pp]rompt\w*\s*[:=]|SYSTEM_|systemMessage|\bsystem\s*[:=]|role\s*:\s*['"`](?:system|user)\b|\binstructions\s*[:=]/;
const STRING_RE = /(["'`])((?:\\.|(?!\1).)*?)\1/g;

function phraseIn(text, kind) {
  const m = PHRASE_CI.exec(text) || TODO_CS.exec(text);
  if (!m) return null;
  if (kind === 'prompt' && /placeholder/i.test(m[0]) && PROMPT_PLACEHOLDER_OK.test(text)) return null;
  return m[0];
}

function jsxSites(lines, ext, ok) {
  const out = [];
  if (!JSX_EXTS.has(ext)) return out;
  const nonBlank = (k, step) => {
    for (let j = k + step; j >= 0 && j < lines.length; j += step) if (lines[j].trim()) return lines[j].trim();
    return '';
  };
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    for (const m of line.matchAll(JSX_TEXT_RE)) {
      const phrase = phraseIn(m[1], 'jsx');
      if (phrase && ok(i, m.index)) out.push({ line: i + 1, kind: 'jsx', phrase });
    }
    const t = line.trim();
    if (t && !/[<>{}=;()`"]/.test(t) && nonBlank(i, -1).endsWith('>') && nonBlank(i, 1).startsWith('<')) {
      const phrase = phraseIn(t, 'jsx');
      if (phrase && ok(i, line.indexOf(t))) out.push({ line: i + 1, kind: 'jsx', phrase });
    }
  }
  return out;
}

function windowSites(lines, maskedLines, kind, openRe, span, ok) {
  const out = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (!openRe.test(lines[i])) continue;
    for (let j = i; j < Math.min(lines.length, i + span); j += 1) {
      for (const m of lines[j].matchAll(STRING_RE)) {
        const phrase = phraseIn(m[2], kind);
        if (phrase && ok(j, m.index)) out.push({ line: j + 1, kind, phrase });
      }
      if (kind === 'prompt' && j > i && !/["'`]/.test(lines[j])) {
        // A line inside a multi-line template literal carries no quote of its own.
        const at = lines[j].search(/\S/);
        const phrase = at >= 0 && literalKindAt(lines, maskedLines, j, at) === 'string' ? phraseIn(lines[j], kind) : null;
        if (phrase) out.push({ line: j + 1, kind, phrase });
      }
      if (j > i && /;\s*$/.test(lines[j])) break;
    }
  }
  return out;
}

/**
 * @param {string[]} lines        raw lines
 * @param {string[]} maskedLines  the masked twin (source-strip.stripStringsAndComments)
 * @param {string} ext            lower-case extension with the dot
 * @returns {Array<{line:number, kind:'jsx'|'response'|'prompt', phrase:string}>} one per line
 */
function findStubText(lines, maskedLines, ext) {
  const ok = (i, col) => {
    const k = literalKindAt(lines, maskedLines, i, col);
    return k !== 'comment' && k !== 'regex';
  };
  const all = [
    ...jsxSites(lines, ext, ok),
    ...windowSites(lines, maskedLines, 'response', RESPONSE_RE, 4, ok),
    ...windowSites(lines, maskedLines, 'prompt', PROMPT_KEY_RE, 12, ok),
  ];
  const seen = new Set();
  return all.filter((s) => (seen.has(s.line) ? false : (seen.add(s.line), true))).sort((a, b) => a.line - b.line);
}

module.exports = { findStubText };
