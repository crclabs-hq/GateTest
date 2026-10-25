'use strict';
/**
 * The citation check (Craig 2026-10-22: "a code check that every price or
 * number in an answer is cited from the fact sheet"; tightened after the
 * adversarial review of #6987, 2026-10-25).
 *
 * A model answer marks the facts it relies on inline as `[fact:<id>]` in
 * the sentence that uses them. An answer passes only when, sentence by
 * sentence:
 *   1. EVERY sentence carries at least one marker, and every marker names a
 *      fact that exists (generated, runtime, or the signed-in customer's own
 *      account facts). A claim needs no figure to be invented — "Full Scan
 *      is free for open-source projects", "we are HIPAA certified", "I've
 *      switched your plan" — so no sentence is exempt;
 *   2. every claim the sentence makes — price, figure (with its unit), date,
 *      percentage, recurrence; lib/support/numbers.js, the one extractor,
 *      after NFKC normalisation — is a claim of a fact cited IN THAT
 *      SENTENCE. A figure is never traced to a fact cited elsewhere, a
 *      figure whose fact states a different unit does not match ("90
 *      modules" against "30/60/90-day"), and a non-ASCII digit or a currency
 *      other than the US dollar every price is charged in never matches;
 *   3. a sentence that states a price names EXACTLY ONE tier and cites that
 *      tier's price fact, and the price is that fact's. No tier (a pronoun,
 *      a bullet under a heading, a partial name) or two tiers fails;
 *   4. a sentence that uses a price word (free, no charge, on us,
 *      complimentary, included, unlimited, trial, discount) or a compliance
 *      word (certified, compliant, SOC, ISO, HIPAA, PCI, GDPR, pen-test,
 *      audit) cites a fact whose text uses that same word.
 *
 * Anything else fails, and the caller replaces the answer (fail closed). The
 * check never edits a figure, never drops a failing sentence and keeps the
 * rest: a partly-invented answer is not shown at all.
 */

const { extractClaims, claimAllowed, normalisedText } = require('./numbers');

const MARKER_RE = /\[fact:([a-z0-9][a-z0-9_.:-]*)\]/gi;
const ANY_BRACKET_FACT_RE = /\[\s*facts?\s*:[^\]]*\]/gi;

/** Words that make a claim about price or compliance without any figure. */
const LEXICON = Object.freeze([
  ['free', /\bfree\b/i],
  ['no charge', /\bno (?:charge|cost)\b/i],
  ['on us', /\bon us\b/i],
  ['complimentary', /\bcomplimentary\b/i],
  ['included', /\bincluded\b/i],
  ['unlimited', /\bunlimited\b/i],
  ['trial', /\btrials?\b/i],
  ['discount', /\bdiscount\w*\b/i],
  ['certified', /\bcertifi\w*\b/i],
  ['compliant', /\bcomplian(?:t|ce)\b/i],
  ['SOC', /\bSOC\b/i],
  ['ISO', /\bISO\b/],
  ['HIPAA', /\bHIPAA\b/i],
  ['PCI', /\bPCI\b/i],
  ['GDPR', /\bGDPR\b/i],
  ['pen-test', /\bpen(?:etration)?[- ]?test\w*\b/i],
  ['audit', /\baudit\w*\b/i],
]);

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

/** Tier subjects a sentence names, from the names each price fact carries. */
function tiersNamed(sentence, facts) {
  const named = new Set();
  const lower = sentence.toLowerCase();
  for (const f of facts.values()) {
    if (!f.id.startsWith('price.')) continue;
    for (const name of f.names || []) {
      const re = new RegExp(`(?:^|[^a-z0-9])${escapeRe(name.toLowerCase())}(?:$|[^a-z0-9])`);
      if (re.test(lower)) { named.add(f.subject); break; }
    }
  }
  return [...named];
}

/**
 * @param {string} answer the model's text, markers included
 * @param {Map<string, object>} facts id → fact (lib/support/facts.js factMap)
 * @returns {{
 *   ok: boolean,
 *   text: string,
 *   cited: string[],
 *   problems: Array<{ kind: string, detail: string, sentence: string }>,
 * }}
 */
function checkCitations(answer, facts) {
  const problems = [];
  const cited = [];
  const body = normalisedText(answer);

  // A marker in any other spelling ("[facts: a, b]", "[fact: a]") is not a
  // citation the check can read — say so rather than treat it as prose.
  for (const m of body.matchAll(ANY_BRACKET_FACT_RE)) {
    if (!/^\[fact:[a-z0-9][a-z0-9_.:-]*\]$/i.test(m[0])) {
      problems.push({ kind: 'malformed-marker', detail: m[0], sentence: m[0] });
    }
  }

  const all = sentences(body);
  if (all.length === 0) problems.push({ kind: 'empty', detail: 'no sentence', sentence: '' });
  for (const sentence of all) {
    const ids = [...sentence.matchAll(MARKER_RE)].map((m) => m[1].toLowerCase());
    const prose = sentence.replace(MARKER_RE, ' ').replace(ANY_BRACKET_FACT_RE, ' ');
    const citedFacts = [];
    for (const id of ids) {
      const f = facts.get(id);
      if (!f) { problems.push({ kind: 'unknown-fact', detail: id, sentence }); continue; }
      citedFacts.push(f);
      if (!cited.includes(id)) cited.push(id);
    }
    if (citedFacts.length === 0) {
      problems.push({ kind: 'uncited-sentence', detail: prose.trim().slice(0, 80), sentence });
      continue;
    }

    // Rule 2: every claim stands on a fact cited in this sentence.
    const allowed = new Set(citedFacts.flatMap((f) => f.claims || []));
    const claims = extractClaims(prose);
    for (const c of claims) {
      if (!claimAllowed(c.token, allowed)) problems.push({ kind: 'uncited-claim', detail: `${c.raw.trim()} (${c.token})`, sentence });
    }

    // Rule 3: a stated price is the one named tier's own price fact.
    const money = claims.filter((c) => c.kind === 'money' || c.kind === 'money-other');
    if (money.length > 0) {
      const tiers = tiersNamed(prose, facts);
      if (tiers.length !== 1) {
        problems.push({ kind: 'price-attribution', detail: `a price in a sentence naming ${tiers.length === 0 ? 'no tier' : `${tiers.length} tiers`}`, sentence });
      } else {
        const priceFact = citedFacts.find((f) => f.id.startsWith('price.') && f.subject === tiers[0]);
        if (!priceFact) {
          problems.push({ kind: 'price-attribution', detail: `a price for ${tiers[0]} without citing its price fact`, sentence });
        } else {
          const own = new Set((priceFact.claims || []).filter((t) => t.startsWith('money:')));
          for (const c of money) {
            if (!own.has(c.token)) problems.push({ kind: 'price-attribution', detail: `${c.raw.trim()} is not the price of ${tiers[0]}`, sentence });
          }
        }
      }
    }

    // Rule 4: price and compliance words stand on a fact that uses them.
    for (const [word, re] of LEXICON) {
      if (re.test(prose) && !citedFacts.some((f) => re.test(`${f.title}. ${f.text}`))) {
        problems.push({ kind: 'uncited-term', detail: word, sentence });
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

module.exports = { checkCitations, sentences, MARKER_RE, LEXICON };
