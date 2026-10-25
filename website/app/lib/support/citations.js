'use strict';
/**
 * The cited-number check (Craig 2026-10-22: "a code check that every price
 * or number in an answer is cited from the fact sheet").
 *
 * A model answer marks the facts it relies on inline as `[fact:<id>]` at the
 * end of the sentence that uses them. An answer passes only when, sentence
 * by sentence:
 *   1. every marker names a fact that exists (generated, runtime, or the
 *      signed-in customer's own account facts the caller supplied);
 *   2. every claim the sentence makes — price, figure, date, percentage,
 *      recurrence (lib/support/numbers.js, the one extractor) — is a claim
 *      of a fact cited IN THAT SENTENCE. A figure is never traced to a fact
 *      cited elsewhere in the answer;
 *   3. a sentence that names exactly one tier and states a price states
 *      THAT tier's price. Rule 2 alone would let "Full Scan costs $199
 *      [fact:tier.full]" through, because the Full Scan description mentions
 *      Scan + Fix's $199; rule 3 is what makes a misattributed price fail.
 *
 * Anything else fails, and the caller replaces the answer (fail closed). The
 * check never edits a figure, never drops an uncited sentence and keeps the
 * rest: a partly-invented answer is not shown at all.
 */

const { extractClaims } = require('./numbers');

const MARKER_RE = /\[fact:([a-z0-9][a-z0-9_.:-]*)\]/gi;
const ANY_BRACKET_FACT_RE = /\[\s*facts?\s*:[^\]]*\]/gi;

/** Split into sentences; markers that open a sentence belong to the one before it. */
function sentences(text) {
  const raw = String(text).split(/(?<=[.!?])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  const out = [];
  for (const s of raw) {
    const lead = s.match(/^(?:\s*\[fact:[^\]]+\])+/i);
    if (lead && out.length > 0) {
      out[out.length - 1] += ` ${lead[0].trim()}`;
      const rest = s.slice(lead[0].length).trim();
      if (rest) out.push(rest);
    } else {
      out.push(s);
    }
  }
  return out;
}

function escapeRe(s) {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Tier subjects a sentence names, from the names each price fact carries.
 * @returns {string[]} subjects, e.g. ['tier:full']
 */
function tiersNamed(sentence, facts) {
  const named = new Set();
  for (const f of facts.values()) {
    if (!f.id.startsWith('price.')) continue;
    for (const name of f.names || []) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(name.toLowerCase())}(?:$|[^a-z0-9])`);
      if (re.test(sentence.toLowerCase())) { named.add(f.subject); break; }
    }
  }
  return [...named];
}

function priceFactFor(subject, facts) {
  for (const f of facts.values()) if (f.id.startsWith('price.') && f.subject === subject) return f;
  return null;
}

/**
 * @param {string} answer the model's text, markers included
 * @param {Map<string, object>} facts id → fact (lib/support/facts.js factMap)
 * @returns {{
 *   ok: boolean,
 *   text: string,
 *   cited: string[],
 *   problems: Array<{ kind: 'unknown-fact'|'uncited-claim'|'price-attribution'|'malformed-marker', detail: string, sentence: string }>,
 * }}
 */
function checkCitations(answer, facts) {
  const problems = [];
  const cited = [];
  const body = typeof answer === 'string' ? answer : '';

  // A marker in any other spelling ("[facts: a, b]", "[fact: a]") is not a
  // citation the check can read — say so rather than treat it as prose.
  for (const m of body.matchAll(ANY_BRACKET_FACT_RE)) {
    if (!/^\[fact:[a-z0-9][a-z0-9_.:-]*\]$/i.test(m[0])) {
      problems.push({ kind: 'malformed-marker', detail: m[0], sentence: m[0] });
    }
  }

  for (const sentence of sentences(body)) {
    const ids = [...sentence.matchAll(MARKER_RE)].map((m) => m[1].toLowerCase());
    const prose = sentence.replace(MARKER_RE, ' ').replace(ANY_BRACKET_FACT_RE, ' ');
    const allowed = new Set();
    for (const id of ids) {
      const f = facts.get(id);
      if (!f) { problems.push({ kind: 'unknown-fact', detail: id, sentence }); continue; }
      if (!cited.includes(id)) cited.push(id);
      for (const t of f.claims || []) allowed.add(t);
    }
    const claims = extractClaims(prose);
    for (const c of claims) {
      if (!allowed.has(c.token)) problems.push({ kind: 'uncited-claim', detail: `${c.raw.trim()} (${c.token})`, sentence });
    }
    const money = claims.filter((c) => c.kind === 'money');
    if (money.length > 0) {
      const tiers = tiersNamed(prose, facts);
      if (tiers.length === 1) {
        const price = priceFactFor(tiers[0], facts);
        const own = new Set((price && price.claims || []).filter((t) => t.startsWith('money:')));
        for (const c of money) {
          if (!own.has(c.token)) problems.push({ kind: 'price-attribution', detail: `${c.raw.trim()} is not the price of ${tiers[0]}`, sentence });
        }
      }
    }
  }

  const text = body
    .replace(MARKER_RE, '')
    .replace(/[ \t]+([.,;:!?])/g, '$1')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/[ \t]+\n/g, '\n')
    .trim();
  return { ok: problems.length === 0, text, cited, problems };
}

module.exports = { checkCitations, sentences, MARKER_RE };
