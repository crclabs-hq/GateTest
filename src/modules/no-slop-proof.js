'use strict';
/**
 * Rule 12, invented-social-proof: HARDCODED star ratings, review counts,
 * "trusted by N" and "N happy customers" copy in markup / JSX text. A generator
 * that writes "4.9 on Google, 340+ reviews" has invented a measurement.
 *
 * Reads the visible text of a file: tags become spaces (same width, so offsets
 * hold), `&nbsp;` and friends become spaces, and every `{...}` expression is
 * blanked to a barrier character, so a value that comes from data (props, a
 * variable, an i18n key, `{'★'.repeat(n)}`) breaks the pattern and stays quiet.
 * A match must start in code in the mask (never inside a JS string or a comment).
 *
 * Fires: a star glyph next to a rating number and a review/rating count; five
 * star glyphs in a row; "trusted by 2,000+ customers"; "500+ happy customers";
 * "280+ reviews". Quiet: "Trusted by couples" (no figure), any figure built
 * from an expression, strings in code, comments, tests, mocks, markdown.
 * Not checked: a testimonial array held in a JS string literal.
 */

const STAR = '(?:\\u2605|\\u2B50)'; // black star, white medium star
const BARRIER = '§';
const GAP = `[^${BARRIER}]{0,60}?`;
const COUNT = '\\d[\\d,.]*\\s?[kKmM]?\\+?';
const WHO = '(?:customers|clients|users|teams|businesses|companies|families|couples|brands|members|patients|homeowners)';
const RULES = [
  { re: new RegExp(`${STAR}\\s*\\d(?:\\.\\d)?\\b${GAP}\\b${COUNT}\\s*(?:\\w+\\s+)?(?:reviews|ratings)\\b`, 'i'), what: 'a star rating with a review count' },
  { re: new RegExp(`\\b\\d(?:\\.\\d)?\\s*/\\s*5\\b${GAP}\\b${COUNT}\\s*(?:\\w+\\s+)?(?:reviews|ratings)\\b`, 'i'), what: 'a rating out of 5 with a review count' },
  { re: new RegExp(`(?:${STAR}\\s*){5}`), what: 'a row of five star glyphs' },
  { re: new RegExp(`\\b(?:trusted|loved|used|chosen)\\s+by\\s+(?:over\\s+|more\\s+than\\s+)?${COUNT}\\s+(?:[\\w-]+\\s+){0,2}${WHO}\\b`, 'i'), what: 'a "trusted by N" count' },
  { re: new RegExp(`\\b\\d[\\d,]*\\+?\\s+(?:happy|satisfied)\\s+${WHO}\\b`, 'i'), what: 'an "N happy customers" count' },
  { re: /\b\d[\d,]*\+\s+(?:5-star\s+|google\s+|verified\s+)?reviews\b/i, what: 'a review count' },
];

const sp = (s) => s.replace(/[^\n\r]/g, ' ');

/** Visible text of `raw` with tags and entities as spaces, `{...}` as barriers; same length. */
function visibleText(raw, jsx) {
  const out = raw.replace(/<[^<>]*>/g, sp).replace(/&(?:nbsp|middot|#160|#183|#xa0|#xb7);/gi, sp);
  if (!jsx) return out;
  let depth = 0;
  return [...out].map((c) => {
    if (c === '{') depth += 1;
    const keep = depth === 0 || c === '\n' ? c : BARRIER;
    if (c === '}' && depth > 0) depth -= 1;
    return keep;
  }).join('');
}

function scanInventedSocialProof(raw, masked, jsx) {
  const text = visibleText(raw, jsx);
  const hits = [];
  const taken = [];
  for (const { re, what } of RULES) {
    const g = new RegExp(re.source, `${re.flags}g`);
    for (let m = g.exec(text); m; m = g.exec(text)) {
      const end = m.index + m[0].length;
      if (masked[m.index] !== raw[m.index] || taken.some(([a, b]) => m.index < b && end > a)) continue;
      taken.push([m.index, end]);
      hits.push({
        rule: 'invented-social-proof',
        offset: m.index,
        severity: 'warning',
        message: `Hardcoded social proof: ${what} ("${m[0].replace(/\s+/g, ' ').trim().slice(0, 60)}") with no data source`,
        fix: 'Render it from real data (reviews API, CMS, props) or remove it; never publish a rating or count the business did not supply.',
      });
    }
  }
  return hits;
}

const PROOF_QUICK_RE = /★|⭐|reviews|ratings|trusted by|loved by|used by|chosen by|happy|satisfied/i;
module.exports = { scanInventedSocialProof, PROOF_QUICK_RE };
