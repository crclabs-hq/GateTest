'use strict';
// Project-wide caller evidence for the perf:event-cleanup rule: who calls a
// function, with what, and from code that itself repeats.
const path = require('path');
const { JS_SOURCE_EXTS } = require('./source-extensions');
const { maskSource } = require('./source-strip');
const { rawArg } = require('./js-functions');
const { kindOfExpr, createLifetimeOracle } = require('./listener-lifetime');
const { createLeakEvidence } = require('./listener-leak-evidence');
const { readProjectTexts } = require('./caller-index');

const IDENT_CHAR_RE = /[\w$]/;

/**
 * Every whole-identifier occurrence of `name` in `text` (not part of a longer
 * identifier, not a property: no identifier character or `$` before or after).
 * `paren` is the offset of the `(` that follows, past whitespace, or -1.
 */
function* identRefs(text, name) {
  for (let at = text.indexOf(name); at !== -1; at = text.indexOf(name, at + name.length)) {
    if (at > 0 && IDENT_CHAR_RE.test(text[at - 1])) continue;
    const end = at + name.length;
    if (end < text.length && IDENT_CHAR_RE.test(text[end])) continue;
    let k = end;
    while (k < text.length && /\s/.test(text[k])) k += 1;
    yield { index: at, paren: text[k] === '(' ? k : -1 };
  }
}

/**
 * Does any non-test file call this function with a page-lifetime target
 * (`init(document.body)`, `init(window)`) as the argument that becomes its
 * parameter? Then a listener on that parameter is a listener on the page.
 * Reads the same project texts as the caller index; blind or unreadable
 * means it cannot be ruled out, so the answer is yes.
 */
function createCallerArgIndex({ projectRoot, isTestPath, incomplete }) {
  let texts = null;
  const answers = new Map();
  return (fn, argIndex, fromFile) => {
    const names = [fn.name, fn.declName, fn.methodName].filter(Boolean);
    if (!names.length) return false;
    const key = `${names[0]}\0${argIndex}\0${fromFile}`;
    if (answers.has(key)) return answers.get(key);
    if (!texts) texts = readProjectTexts(projectRoot, isTestPath, { incomplete });
    let hit = texts.blind;
    for (const src of texts.sources) {
      if (hit) break;
      const text = JS_SOURCE_EXTS.includes(path.extname(src.file)) ? maskSource(src.text, src.rel) : src.text;
      for (const name of names) {
        for (const ref of identRefs(text, name)) {
          if (hit) break;
          if (ref.paren < 0) continue;
          const arg = rawArg(text, src.text.length === text.length ? src.text : text, ref.paren, argIndex);
          if (arg && kindOfExpr(arg) === 'global') hit = true;
        }
      }
    }
    answers.set(key, hit);
    return hit;
  };
}

/**
 * Does any non-test file call this function from code that itself shows
 * repeating (a turbo:load handler, a Vue `mounted`, a click handler)? Then an
 * exported setup function re-runs and its listeners pile up (django
 * inlines.js, rails ERB layouts). A caller we cannot read is NOT evidence:
 * the oracle default is "may run again", this index only answers "shown to".
 */
function createCallerRepeatIndex({ projectRoot, isTestPath, incomplete }) {
  let texts = null;
  const answers = new Map();
  return (fn, fromFile) => {
    const names = [fn.name, fn.exportName, fn.declName, fn.methodName].filter(Boolean);
    if (!names.length) return false;
    const key = `${names.join('|')}\0${fromFile}`;
    if (answers.has(key)) return answers.get(key);
    if (!texts) texts = readProjectTexts(projectRoot, isTestPath, { incomplete });
    let hit = false;
    for (const src of texts.sources) {
      if (hit) break;
      if (src.file === fromFile) continue;
      const text = JS_SOURCE_EXTS.includes(path.extname(src.file)) ? maskSource(src.text, src.rel) : src.text;
      const raw = src.text.length === text.length ? src.text : text;
      let evidence = null;
      for (const name of names) {
        for (const ref of identRefs(text, name)) {
          if (hit) break;
          evidence = evidence || createLeakEvidence(text, raw, createLifetimeOracle(text, raw, { isExternallyReferenced: () => false }));
          hit = ref.paren >= 0 ? evidence.hasEvidence(ref.index) : evidence.referenceRepeats(ref.index);
        }
      }
    }
    answers.set(key, hit);
    return hit;
  };
}

module.exports = { createCallerArgIndex, createCallerRepeatIndex };
