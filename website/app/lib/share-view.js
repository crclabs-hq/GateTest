'use strict';
/**
 * What a shared playground link carries: the part of the result the shared
 * view renders, in a size a link can hold.
 *
 * Until 2026-11-22 the whole result was signed into the URL: 9,500 characters
 * for a small repository, 17,700 for express (measured), past what chat,
 * e-mail and some proxies accept. The result is now trimmed to what
 * /playground draws on a shared view (summary, grade, the top findings, one
 * card per module that has something to say) and compressed before it is
 * signed (lib/share-token.js). When the trimmed copy still does not fit the
 * budget, the least useful part goes first: clean module cards, then message
 * length, then findings. Every cut is recorded in `shareTrim`, so the shared
 * view says it is showing less than the scan found. Pure; no Node imports.
 */

/** Longest token a shared link may carry, in characters (the whole URL stays under 2,000). */
const SHARE_TOKEN_BUDGET = 1800;

/** Findings a shared view keeps at most (the page shows 8) and at least. */
const SHARE_MAX_FINDINGS = 8;
const SHARE_MIN_FINDINGS = 3;

/** Sum of every finding the run counted, from the band counts when the result has them. */
function findingTotal(result) {
  const c = result && result.counts;
  if (c && typeof c === 'object') {
    const sum = ['blocking', 'held', 'warning', 'info'].reduce((s, k) => s + (Number.isFinite(c[k]) ? c[k] : 0), 0);
    if (sum > 0) return sum;
  }
  return Number.isFinite(result && result.totalIssues) ? result.totalIssues : 0;
}

const slimModule = (m) => {
  const out = { name: m.name, status: m.status, checks: m.checks, issues: m.issues, duration: Math.round(m.duration || 0) };
  if (m.bands) out.bands = m.bands;
  if (m.skipped) out.skipped = m.skipped;
  return out;
};

const isClean = (m) => m.status === 'passed' && !m.issues;

/**
 * @param {Record<string, any>} result
 * @param {{ maxFindings?: number, messageChars?: number, collapseClean?: boolean }} [opts]
 */
function trimForShare(result, opts = {}) {
  const { maxFindings = SHARE_MAX_FINDINGS, messageChars = 200, collapseClean = false } = opts;
  const { viewer: _viewer, ...rest } = result || {};
  const out = { ...rest };
  let trimmed = false;
  const shareTrim = {};
  if (Array.isArray(out.modules)) {
    let mods = out.modules.map(slimModule);
    if (collapseClean) {
      const keep = mods.filter((m) => !isClean(m));
      if (keep.length < mods.length) {
        shareTrim.modulesCollapsed = mods.length - keep.length;
        trimmed = true;
      }
      mods = keep;
    }
    out.modules = mods;
  }
  if (Array.isArray(out.topFindings)) {
    const total = findingTotal(result);
    const list = out.topFindings.slice(0, maxFindings).map((f) => {
      const message = String(f.message || '');
      if (message.length > messageChars) trimmed = true;
      return { ...f, message: message.length > messageChars ? `${message.slice(0, messageChars - 1)}…` : message };
    });
    shareTrim.findingsShown = list.length;
    shareTrim.findingsTotal = Math.max(total, list.length);
    if (list.length < out.topFindings.length) trimmed = true;
    out.topFindings = list;
  }
  if (trimmed) out.shareTrim = shareTrim;
  return out;
}

/** The ladder `signShare` walks, least costly cut first. */
const TRIM_LADDER = Object.freeze([
  {},
  { collapseClean: true },
  { collapseClean: true, messageChars: 140 },
  { collapseClean: true, messageChars: 100, maxFindings: 5 },
  { collapseClean: true, messageChars: 80, maxFindings: SHARE_MIN_FINDINGS },
]);

module.exports = { trimForShare, findingTotal, TRIM_LADDER, SHARE_TOKEN_BUDGET, SHARE_MAX_FINDINGS };
