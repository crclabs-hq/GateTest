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
 * length, then findings, then module cards, and last (a result so large or so
 * random that nothing else fits) everything but the headline: grade, score,
 * counts and a few short sentences, so a token NEVER exceeds the budget. Every
 * cut is recorded in `shareTrim`, so the shared view says it is showing less
 * than the scan found. Pure; no Node imports.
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

const clip = (v, n) => {
  const t = String(v == null ? '' : v);
  return t.length > n ? `${t.slice(0, Math.max(n - 1, 0))}…` : t;
};

/** The headline a shared view cannot do without; every free-text field is clipped by `clip`. */
const ESSENTIAL_KEYS = [
  'status', 'repo_url', 'tier', 'totalModules', 'freeModules', 'engine', 'checked', 'totalIssues', 'duration',
  'healthScore', 'grade', 'gradeColor', 'blockingCount', 'warningCount', 'infoCount', 'scannedAt', 'counts',
  // The header's id and commit, and the "Save this scan" claim's inputs (lib/scan-claim.js): short, so every rung keeps them.
  'scanId', 'commitSha', 'branch',
  // Which surface minted the link (lib/web-scan-share.js): without it a headline-only token never verifies on /web or /wp.
  'shareSurface',
];
/** The numbers of `coverage` the header and the claim read; its free text never rides the headline-only form. */
const COVERAGE_NUMBER_KEYS = ['filesAnalysed', 'filesInRepo', 'engineMs', 'fetchMs', 'wallMs', 'scanned', 'total'];
/** Module names the "Save this scan" claim records (lib/scan-claim.js `modulesRun`: 16 names of 64 characters at most). */
const CLAIM_MODULES = 16;
const CLAIM_MODULE_CHARS = 64;

/**
 * The names the claim reads, taken from the UNTRIMMED result, so a trimmed module list
 * (clean cards collapsed, cards dropped) never changes what a saved scan records.
 * @param {Record<string, any>} result
 * @param {number} [count]
 * @param {number} [chars]
 */
function claimModules(result, count = CLAIM_MODULES, chars = CLAIM_MODULE_CHARS) {
  // Already carried (a result trimmed once and trimmed again): keep what the first trim took from the full list.
  const list = Array.isArray(result && result.claimModules)
    ? result.claimModules.map((name) => ({ name }))
    : (Array.isArray(result && result.modules) ? result.modules : []);
  return list.map((m) => (m && typeof m.name === 'string' ? m.name.slice(0, CLAIM_MODULE_CHARS) : null)).filter(Boolean)
    .slice(0, CLAIM_MODULES).slice(0, count).map((n) => n.slice(0, chars));
}
const ESSENTIAL_TEXT_KEYS = ['engineNote', 'countLabel', 'gradeSummary', 'resultHeader', 'scopeLabel', 'upgradeNote'];

/**
 * @param {Record<string, any>} result
 * @param {{ maxFindings?: number, messageChars?: number, collapseClean?: boolean, fieldChars?: number, maxModules?: number, essentials?: number }} [opts]
 *   `essentials` is the clip length of the headline-only form (modules and findings not carried).
 */
function trimForShare(result, opts = {}) {
  const { maxFindings = SHARE_MAX_FINDINGS, messageChars = 200, collapseClean = false, fieldChars = 0, maxModules = Infinity, essentials = 0 } = opts;
  const { viewer: _viewer, ...rest } = result || {};
  if (essentials > 0) return essentialsOnly(rest, result, essentials);
  const out = { ...rest };
  if (Array.isArray(out.modules)) out.claimModules = claimModules(result);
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
    if (mods.length > maxModules) {
      shareTrim.modulesOmitted = mods.length - maxModules;
      mods = mods.slice(0, maxModules);
      trimmed = true;
    }
    out.modules = mods;
  }
  if (Array.isArray(out.topFindings)) {
    const total = findingTotal(result);
    let shortened = 0;
    const list = out.topFindings.slice(0, maxFindings).map((f) => {
      const message = String(f.message || '');
      const cut = message.length > messageChars;
      if (cut) shortened += 1;
      const f2 = { ...f, message: cut ? clip(message, messageChars) : message };
      if (fieldChars > 0) for (const k of ['module', 'rule', 'file']) if (typeof f2[k] === 'string') f2[k] = clip(f2[k], fieldChars);
      return f2;
    });
    if (shortened > 0) {
      shareTrim.messagesShortened = shortened;
      trimmed = true;
    }
    shareTrim.findingsShown = list.length;
    shareTrim.findingsTotal = Math.max(total, list.length);
    if (list.length < out.topFindings.length) trimmed = true;
    out.topFindings = list;
  }
  if (trimmed) out.shareTrim = shareTrim;
  return out;
}

/** Headline only: the last rungs, bounded whatever the input holds (strings clipped to `n`). */
function essentialsOnly(rest, original, n) {
  const out = {};
  for (const k of ESSENTIAL_KEYS) if (rest[k] !== undefined) out[k] = rest[k];
  // gradeSummary is the claim's summary (300 characters); only the last two rungs shorten it.
  for (const k of ESSENTIAL_TEXT_KEYS) if (typeof rest[k] === 'string') out[k] = clip(rest[k], k === 'gradeSummary' && n >= 120 ? 300 : n);
  if (rest.partial && typeof rest.partial === 'object') {
    out.partial = { status: rest.partial.status, ...(typeof rest.partial.sentence === 'string' ? { sentence: clip(rest.partial.sentence, n) } : {}) };
  }
  if (typeof out.engine === 'string') out.engine = clip(out.engine, 24);
  if (typeof out.grade === 'string') out.grade = clip(out.grade, 4);
  if (typeof out.gradeColor === 'string') out.gradeColor = clip(out.gradeColor, 16);
  if (typeof out.scannedAt === 'string') out.scannedAt = clip(out.scannedAt, 32);
  if (typeof out.tier === 'string') out.tier = clip(out.tier, 24);
  if (typeof out.status === 'string') out.status = clip(out.status, 16);
  const cov = rest.coverage && typeof rest.coverage === 'object' ? rest.coverage : null;
  if (cov) {
    out.coverage = {};
    for (const k of COVERAGE_NUMBER_KEYS) if (Number.isFinite(cov[k])) out.coverage[k] = cov[k];
    if (typeof cov.partial === 'boolean') out.coverage.partial = cov.partial;
  }
  for (const k of ['scanId', 'commitSha', 'branch']) if (typeof out[k] === 'string') out[k] = clip(out[k], 64);
  // The claim's names shrink only on the last two rungs, where the budget forces it.
  out.claimModules = n >= 120 ? claimModules(original) : n >= 48 ? claimModules(original, 8, 32) : claimModules(original, 4, 16);
  out.modules = [];
  out.topFindings = [];
  out.shareTrim = {
    essentialsOnly: true,
    findingsShown: 0,
    findingsTotal: findingTotal(original),
    modulesOmitted: Array.isArray(rest.modules) ? rest.modules.length : 0,
  };
  return out;
}

/** The ladder `signShare` walks, least costly cut first; the last rungs always fit the budget. */
const TRIM_LADDER = Object.freeze([
  {},
  { collapseClean: true },
  { collapseClean: true, messageChars: 140 },
  { collapseClean: true, messageChars: 100, maxFindings: 5, fieldChars: 120 },
  { collapseClean: true, messageChars: 80, maxFindings: SHARE_MIN_FINDINGS, fieldChars: 120 },
  { collapseClean: true, messageChars: 60, maxFindings: 1, fieldChars: 80, maxModules: 20 },
  { collapseClean: true, messageChars: 0, maxFindings: 0, maxModules: 10 },
  { essentials: 120 },
  { essentials: 48 },
  { essentials: 16 },
]);

module.exports = { trimForShare, findingTotal, TRIM_LADDER, SHARE_TOKEN_BUDGET, SHARE_MAX_FINDINGS };
