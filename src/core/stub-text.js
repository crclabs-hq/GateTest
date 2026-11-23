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
const CODE_TOKEN_RE = /^[a-z0-9]+(?:[-_.:][a-z0-9]+)+$/i;
// A prompt that tells a model to "use a placeholder" is an instruction, not unfinished work.
const PROMPT_PLACEHOLDER_OK = /\bplaceholder\b(?!\s+(?:prompt|text|content)\b)/i;

const JSX_EXTS = new Set(['.jsx', '.tsx', '.js', '.mjs']);
const JSX_TEXT_RE = /(?<=>)([^<>{}]+)(?=<)/g;
const RESPONSE_RE = /\b(?:res|response|reply|ctx|c)\s*\.\s*(?:send|json|end|write)\s*\(|\b(?:Next)?Response(?:\.json)?\s*\(|\bjson\s*\(\s*\{|\bsendResponse\s*\(|\bnew\s+(?:TRPCError|HTTPException)\s*\(|\bcreateError\s*\(/;
// The key's value must be (or begin) a string: `prompts: 12` is a count, not a prompt.
const PROMPT_KEY_RE = /\b\w*prompt\w*\s*[:=]\s*(?:["'`]|$)/i;
const PROMPT_OTHER_RE = /SYSTEM_|systemMessage|\bsystem\s*[:=]|role\s*:\s*['"`](?:system|user)\b|\binstructions\s*[:=]/;
// Copy-bearing keys in component files: `label: "Coming soon"`, `description="..."`.
const COPY_RE = /\b(?:label|title|description|body|text|heading|subtitle|caption|tagline|summary|cta)\s*[:=]/;
const COPY_EXTS = new Set(['.tsx', '.jsx']);
/**
 * The string literals on one line, as { index, quote, body }, by ONE left-to-right pass: an escape (`\x`)
 * consumes two characters; a string ends at the first unescaped matching quote. A quote that never closes is
 * remembered per quote character (`dead`) and not re-scanned, so every character is looked at a bounded number
 * of times: at most one failing scan to the end of the line per quote kind, plus one pass over the matched
 * strings. The regex this replaced (`(["'`])((?:\\[\s\S]|(?!\1)[^\\])*?)\1`) retried every later quote after a
 * failed one and was quadratic on a line of escaped quotes (40,000 of them took seconds).
 * `budget.steps` counts characters examined, so a test can assert the bound without a clock.
 */
function stringLiterals(line, budget = { steps: 0 }) {
  const out = [];
  const dead = new Set();
  const n = line.length;
  let i = 0;
  while (i < n) {
    const q = line[i];
    budget.steps += 1;
    if ((q !== '"' && q !== "'" && q !== '`') || dead.has(q)) { i += 1; continue; }
    let j = i + 1;
    let closed = -1;
    while (j < n) {
      budget.steps += 1;
      const c = line[j];
      if (c === '\\') { j += 2; continue; }
      if (c === q) { closed = j; break; }
      j += 1;
    }
    if (closed < 0) { dead.add(q); i += 1; continue; }
    out.push({ index: i, quote: q, body: line.slice(i + 1, closed) });
    i = closed + 1;
  }
  return out;
}

// The sentence states the rule AGAINST the marker ("No <marker> images, <marker>, ...", "never written as
// a <marker>", "a build that makes up ... a <marker> fails instead of shipping"). The evidence is a
// negator tied to the phrase, never to the sentence at large (examples live in
// tests/stub-text-negated-sentence.test.js):
//   - a negator that opens the sentence governs the phrase only through its OWN list: the first item after
//     it (up to the first comma) must itself hold a marker word, so a negated list of markers is one rule
//     and "No pricing yet, <marker>" is not (the second item is copy);
//   - a negator within 40 characters before the phrase with no comma or sentence punctuation between;
//   - the phrase inside a subordinate clause ("a build that has a <marker>") that "fails" the build:
//     `fails` straight after it, followed by "instead of" / "the build|gate|check" / the sentence end.
//     "This <marker> fails gracefully" is the thing failing, not a rule, and still fires.
// The matched words never count (a "not yet implemented" phrase is itself the stub); a negator in another
// sentence never carries over.
const NEGATOR = String.raw`(?:no|never|not|without|avoid|don't|do\s+not|must\s+not|mustn't|cannot|can't|reject|forbid|ban)`;
const OPENS_NEGATED_RE = new RegExp(String.raw`^\s*(?:[-*•]\s*)?(?:please\s+)?${NEGATOR}\b`, 'i');
const NEAR_NEGATOR_RE = new RegExp(String.raw`\b${NEGATOR}\b[^.!?;:,\n]{0,40}$`, 'i');
const SUBORDINATE_RE = /\b(?:that|which|with|containing|using|if)\b[^.!?;:\n]*$/i;
const FAILS_AFTER_RE = /^\s*(?:fails?\s*(?:instead\s+of\b|the\s+(?:build|gate|check|scan|review)\b|[.,;!]|$)|is\s+(?:rejected|banned|forbidden|not\s+allowed)\b|are\s+(?:rejected|banned|forbidden|not\s+allowed)\b)/i;
const MARKER_ANY_RE = new RegExp(`${PHRASE_CI.source}|${TODO_CS.source}`, 'i');
function negatedHere(text, at, len) {
  const sentenceStart = Math.max(text.lastIndexOf('. ', at) + 2, text.lastIndexOf('\n', at) + 1, 0);
  const before = text.slice(sentenceStart, at);
  const opener = OPENS_NEGATED_RE.exec(before);
  if (opener) {
    const rest = before.slice(opener[0].length);
    const firstItem = rest.slice(0, rest.indexOf(',') < 0 ? rest.length : rest.indexOf(','));
    const sameItem = !rest.includes(',');
    if (sameItem || MARKER_ANY_RE.test(firstItem)) return true;
  }
  return NEAR_NEGATOR_RE.test(before) || (SUBORDINATE_RE.test(before) && FAILS_AFTER_RE.test(text.slice(at + len)));
}

function phraseIn(text, kind, whole = text, offset = 0) {
  const re = new RegExp(`${PHRASE_CI.source}|${TODO_CS.source}`, 'gi');
  for (const m of text.matchAll(re)) {
    if (/^todo$/i.test(m[0]) && m[0] !== 'TODO') continue; // no-slop-ok: the rule's own marker word
    if (kind === 'prompt' && /placeholder/i.test(m[0]) && PROMPT_PLACEHOLDER_OK.test(text)) continue;
    if (negatedHere(whole, offset + m.index, m[0].length)) continue;
    return m[0];
  }
  return null;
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
      // Text directly inside <code> that is a kebab/snake/dotted token (a rule id such as `placeholder-image`) is shown, not copy; <code>Coming soon</code> is copy.
      if (line.slice(Math.max(0, m.index - 6), m.index) === '<code>' && CODE_TOKEN_RE.test(m[1].trim())) continue;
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
    // A long window only when the opener leaves a template literal open (a multi-line prompt).
    const open = ((lines[i].match(/`/g) || []).length % 2) === 1;
    const reach = open ? span : Math.min(span, 6);
    for (let j = i; j < Math.min(lines.length, i + reach); j += 1) {
      for (const m of stringLiterals(lines[j])) {
        // The whole line is the negation's context: a negated list of markers on one line is one rule.
        const phrase = phraseIn(m.body, kind, lines[j], m.index + 1);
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
 * @returns {Array<{line:number, kind:'jsx'|'response'|'prompt'|'copy', phrase:string}>} one per line
 */
function findStubText(lines, maskedLines, ext) {
  const ok = (i, col) => {
    const k = literalKindAt(lines, maskedLines, i, col);
    return k !== 'comment' && k !== 'regex';
  };
  const all = [
    ...jsxSites(lines, ext, ok),
    ...windowSites(lines, maskedLines, 'response', RESPONSE_RE, 6, ok),
    ...windowSites(lines, maskedLines, 'prompt', { test: (l) => PROMPT_KEY_RE.test(l) || PROMPT_OTHER_RE.test(l) }, 80, ok),
    ...(COPY_EXTS.has(ext) ? windowSites(lines, maskedLines, 'copy', COPY_RE, 3, ok) : []),
  ];
  const seen = new Set();
  return all.filter((s) => (seen.has(s.line) ? false : (seen.add(s.line), true))).sort((a, b) => a.line - b.line);
}

module.exports = { findStubText, stringLiterals };
