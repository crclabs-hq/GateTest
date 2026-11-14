'use strict';

/**
 * What the shared scan result card may show for a result (pure, no imports, so
 * the client component and a node test can both load it).
 *
 * score:
 *   'full'         no `verdict` (the /web route, an older response) or a verdict
 *                  of clean/findings: rendered exactly as before
 *   'covered_only' verdict 'partial': the score only covers what was checked
 *   'hidden'       verdict 'not_checked': a 100 / A beside "could not scan" is a
 *                  false pass, so no number and no grade are shown
 * paywall:
 *   'none'   nothing hidden by the preview
 *   'offer'  a purchase may be offered (the card's own sales gate still applies)
 *   'closed' the server said paused, or sent no checkout URL: never a buy link
 *
 * @param {{ verdict?: string, paywall?: { remainingCount?: number, state?: string, ctaUrl?: string } | null }} result
 * @returns {{ score: 'full'|'covered_only'|'hidden', paywall: 'none'|'offer'|'closed' }}
 */
function resultCardPlan(result) {
  const r = result || {};
  const score = r.verdict === 'not_checked' ? 'hidden' : r.verdict === 'partial' ? 'covered_only' : 'full';
  const p = r.paywall;
  let paywall = 'none';
  if (p && p.remainingCount > 0) {
    paywall = p.state === 'paused' || typeof p.ctaUrl !== 'string' || p.ctaUrl === '' ? 'closed' : 'offer';
  }
  return { score, paywall };
}

module.exports = { resultCardPlan };
