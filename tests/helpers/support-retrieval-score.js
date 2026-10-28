'use strict';

/**
 * Scores the labelled question set (tests/support-retrieval-set.json)
 * through the real flag-off path — handleStatelessMessage, the reply a
 * customer gets with GATETEST_SUPPORT_AGENT_ENABLED off — so the number is
 * what customers see, not what one function returns.
 *
 * Per question:
 *   route   correct when triage's intent equals the label.
 *   facts   (scored only when the label is not null), two ways:
 *     answered (the review of PR 7007's measure)
 *       'none' → nothing is cited (the can't-answer line);
 *       ids    → at least one labelled id is cited.
 *     exact (stricter: no noise beside the answer)
 *       'none' → as above;
 *       ids    → answered, AND every cited id is labelled, accepted, or
 *                the sales status.
 * A label ending in * matches an id prefix ("price.*").
 *
 * toPerson (fix/support-money-escapes round 2, default-deny): an entry whose
 * answer is in a money category or uses a word nothing safe explains now goes
 * to a PERSON, not a quoted fact. Its `facts` label is unchanged (what a fact
 * could answer); `toPerson` is the reason it is not automated. The scorer
 * reports whether each one really reached a person (state 'handoff'), so a
 * floor can drop ONLY by these labelled entries, in the direction of "reaches
 * a person" (tests/support-retrieval-heldout.test.js).
 *
 * Two sets share this scorer: the tuning set above, and the held-out set
 * (tests/support-retrieval-heldout.json), which is never used for tuning.
 */

const path = require('node:path');

const SET = require(path.join(__dirname, '..', 'support-retrieval-set.json'));
const HELDOUT = require(path.join(__dirname, '..', 'support-retrieval-heldout.json'));

function matches(id, patterns) {
  return patterns.some((p) => (p.endsWith('*') ? id.startsWith(p.slice(0, -1)) : id === p));
}

/** @returns {{ answered: boolean, exact: boolean } | null} null: not scored (a person answers it) */
function scoreOne(entry, cited) {
  if (entry.facts === null) return null;
  if (entry.facts === 'none') return { answered: cited.length === 0, exact: cited.length === 0 };
  const ok = [...entry.facts, ...(entry.accept || []), 'runtime.sales'];
  const answered = cited.some((id) => matches(id, entry.facts));
  return { answered, exact: answered && cited.every((id) => matches(id, ok)) };
}

/**
 * @param {{ wt?: string, set?: object }} [opts]
 *   wt: a checkout root to load the support code from (default: this one)
 *   set: the labelled set to score (default: the tuning set)
 */
async function scoreSet({ wt = path.join(__dirname, '..', '..'), set = SET } = {}) {
  const { handleStatelessMessage } = require(path.join(wt, 'website/app/lib/support/chat-handler'));
  const { classify } = require(path.join(wt, 'website/app/lib/support/intent'));
  const rows = [];
  for (const entry of set.questions) {
    const r = await handleStatelessMessage({
      body: { message: entry.q }, env: {}, clientIp: () => '203.0.113.9',
      limiter: { check: async () => ({ allowed: true }) },
    });
    const cited = r.body.citations.map((c) => c.id);
    const intent = classify(entry.q).intent;
    rows.push({
      q: entry.q, intent, cited, routeOk: intent === entry.route, facts: scoreOne(entry, cited),
      state: r.body.state, handoff: r.body.handoff ? r.body.handoff.reason : null,
      toPerson: entry.toPerson || null, scored: Array.isArray(entry.facts),
    });
  }
  const scored = rows.filter((r) => r.facts !== null);
  return {
    rows,
    answered: { correct: scored.filter((r) => r.facts.answered).length, total: scored.length },
    exact: { correct: scored.filter((r) => r.facts.exact).length, total: scored.length },
    route: { correct: rows.filter((r) => r.routeOk).length, total: rows.length },
    toPerson: {
      labelled: rows.filter((r) => r.toPerson).length,
      labelledScored: rows.filter((r) => r.toPerson && r.scored).length,
      reached: rows.filter((r) => r.toPerson && r.state === 'handoff' && r.cited.length === 0).length,
    },
  };
}

module.exports = { SET, HELDOUT, scoreSet, scoreOne, matches };
