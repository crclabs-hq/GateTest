'use strict';

/**
 * What a customer may read about a check that did not run: ONE definition
 * (Doctrine #4), imported by every renderer of a not-checked reason.
 *
 * Measured 2026-11-22 on production (/web?url=https://example.com/): the page
 * printed each browser module's raw reason, a Playwright "npx playwright
 * install ... <3 Playwright Team" banner with the box's cache path, and an
 * "npm install playwright" instruction on a website scan. The raw reason is
 * for operators (server logs, the signed JSON); the page gets a class and a
 * sentence.
 *
 * Pure, no requires: the browser bundle imports it.
 */

/** The classes, most specific first. Order matters: the first match wins. */
const CLASSES = Object.freeze([
  // Lighthouse is a repository-side tool and says "repository" in its reason; it is not a browser check on this scan.
  { key: 'unavailable', test: /lighthouse/i },
  { key: 'browser', test: /browser|chromium|chrome-headless|playwright|webkit|firefox|headless|runtime checks/i },
  { key: 'repository', test: /source code|reads? (the )?(source|files)|repository|project files|lockfile|package\.json|no files? (were|was)? ?(found|applicable)/i },
  { key: 'deployed-site', test: /deployed site|live site|needs? a (live|deployed)|wordpress|no live url/i },
  { key: 'account', test: /account|installation|api key|credential|entitle|licen[cs]e|sign(ed)? in/i },
  { key: 'timeout', test: /timed? ?out|time limit|ran out of time|budget/i },
  { key: 'failed', test: /^crashed\b|crashed|threw|failed to run|did not complete|did not finish|did not report/i },
]);

const UNAVAILABLE = 'unavailable';

/** Singular and plural sentence for each class; the count is part of the sentence. */
const SENTENCES = Object.freeze({
  browser: (n) => `${n} browser check${n === 1 ? '' : 's'} did not run on this scan`,
  'deployed-site': (n) => `${n} check${n === 1 ? ' needs' : 's need'} a deployed site and did not run`,
  repository: (n) => `${n} check${n === 1 ? ' needs' : 's need'} a repository and ${n === 1 ? 'is' : 'are'} not part of a website scan`,
  account: (n) => `${n} check${n === 1 ? ' needs' : 's need'} an account scan and did not run`,
  timeout: (n) => `${n} check${n === 1 ? '' : 's'} timed out before finishing`,
  failed: (n) => `${n} check${n === 1 ? '' : 's'} could not complete on this scan`,
  [UNAVAILABLE]: (n) => `${n} check${n === 1 ? ' is' : 's are'} not available on this scan`,
});

/** Singular phrase for one reason (a tooltip, a tile): same classes, no count. */
const PHRASES = Object.freeze({
  browser: 'browser checks did not run on this scan',
  'deployed-site': 'needs a deployed site',
  repository: 'needs a repository, so it is not part of a website scan',
  account: 'needs an account scan',
  timeout: 'timed out before finishing',
  failed: 'could not complete on this scan',
  [UNAVAILABLE]: 'not available on this scan',
});

/**
 * THE ALLOWLIST: the only reason texts that reach a page as themselves. Each is a sentence we
 * author (site-grade.js, site-grade-probe.js, scan-modules/*.ts), matched whole and rebuilt from
 * validated slots (digits only), never echoed. Anything else, whatever it looks like, becomes its
 * class sentence. A denylist of "internals" cannot be complete (hosts, URLs with credentials, SQL,
 * env values, home paths all passed it); a closed list can.
 */
const GRADE_CHECKS = 'security headers|cookie|accessibility';
const ALLOWED = Object.freeze([
  { re: /^the page answered HTTP (\d{3}) \(blocked or an error page\), so it does not describe the site$/, out: (m) => `the page answered HTTP ${m[1]} (blocked or an error page), so it does not describe the site` },
  { re: /^the page could not be fetched$/, out: () => 'the page could not be fetched' },
  { re: /^no response timing was recorded for this page$/, out: () => 'no response timing was recorded for this page' },
  { re: /^no TLS handshake was attempted$/, out: () => 'no TLS handshake was attempted' },
  { re: /^no TLS handshake within (\d{1,3}) s$/, out: (m) => `no TLS handshake within ${m[1]} s` },
  // describeError() appends the socket error code in parentheses; the code is dropped, never shown.
  { re: /^the TLS handshake did not complete \([A-Za-z0-9_ .:-]{0,80}\)$/, out: () => 'the TLS handshake did not complete' },
  { re: /^the URL could not be parsed$/, out: () => 'the URL could not be parsed' },
  { re: /^the URL is not https, so there is no TLS to probe$/, out: () => 'the URL is not https, so there is no TLS to probe' },
  { re: /^the page content is an iframe that this scan did not fetch$/, out: () => 'the page content is an iframe that this scan did not fetch' },
  { re: new RegExp(`^the (${GRADE_CHECKS}) check (did not finish|did not run|did not report a result|failed to run|was skipped)$`), out: (m) => `the ${m[1]} check ${m[2]}` },
]);

/** Authored "nothing to read" skip sentences (website/app/lib/scan-modules/*.ts), matched whole, case-insensitive. */
const ALLOWED_SKIPS = new Set([
  'no .github/workflows/*.yml files found',
  'no dependencies or lifecycle scripts to inspect',
  'no dockerfile, kubernetes manifest, or terraform file found',
  'no eligible source files for ai review',
  'no files referenced auth primitives (jwt/session/bcrypt/cookie/password)',
  'no files to analyse',
  'no files to inspect',
  'no jsx/tsx files to inspect',
  'no link-bearing files found',
  'no lintable source files',
  'no non-test source files to inspect',
  'no package.json at repo root',
  'no readable files to parse',
  'no source files to analyse',
  'no source files to inspect',
  'no sql migration files found',
  'no test files found',
  'repo tree empty',
  // api/scan/fix/route.ts fix-report sections.
  'not part of this tier',
  'the request carried no original file contents to analyse',
  'it is computed from the pair review, which failed',
  'this run produced no result for it',
]);

/** The rebuilt sentence when the reason is on the allowlist, else null. */
function allowedSentence(reason) {
  if (typeof reason !== 'string') return null;
  const t = reason.trim();
  if (t.length === 0 || t.length > 200) return null;
  if (ALLOWED_SKIPS.has(t.toLowerCase())) return t;
  for (const a of ALLOWED) {
    const m = a.re.exec(t);
    if (m) return a.out(m);
  }
  return null;
}

/** The class a raw reason (and, as a fallback, its module name) falls in. */
function classifyNotChecked(reason, moduleName) {
  const text = `${typeof reason === 'string' ? reason : ''}`;
  const hit = CLASSES.find((c) => c.test.test(text));
  if (hit) return hit.key;
  // A module that gave no reason at all is judged on its name: crossBrowser, visualRegression ... name the browser.
  if (typeof moduleName === 'string' && /browser|visual|console|runtime|mobile|interactive|explorer|formtesting|designsystem/i.test(moduleName) && text.trim() === '') return 'browser';
  return UNAVAILABLE;
}

/** One short customer phrase for a raw reason; never passes the raw text through. */
function describeNotChecked(reason, moduleName) {
  return PHRASES[classifyNotChecked(reason, moduleName)];
}

/**
 * The one sentence a page may print for a raw reason: an allowlisted authored sentence, rebuilt from
 * validated slots, else the class phrase. `fallbackKey` names the class when nothing matches
 * (a section that FAILED says "could not complete", not "not available").
 */
function customerReason(reason, moduleName, fallbackKey) {
  const own = allowedSentence(reason);
  if (own) return own;
  const key = classifyNotChecked(reason, moduleName);
  return PHRASES[key === UNAVAILABLE && fallbackKey && PHRASES[fallbackKey] ? fallbackKey : key];
}

/**
 * Group the not-checked list into one line per class, largest first:
 * eight browser modules are one line, "8 browser checks did not run on this scan".
 *
 * @param {Array<{module?:string, reason?:string}>|null|undefined} list
 * @returns {Array<{key:string, count:number, text:string}>}
 */
function summarizeNotChecked(list) {
  const counts = new Map();
  for (const n of Array.isArray(list) ? list : []) {
    if (!n) continue;
    const key = classifyNotChecked(n.reason, n.module);
    counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count, text: SENTENCES[key](count) }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/**
 * The web card's wording of the Health Score summary: the engine's sentence names modules in camelCase
 * ("12 of 20 modules not checked: tlsSecurity, ..."); the page says how many checks the score covers and
 * lets NotCheckedLines say which kinds did not run. The CLI keeps the engine's line.
 */
function customerSummary(summary, notCheckedCount, totalModules) {
  if (typeof summary !== 'string') return '';
  const i = summary.indexOf(' Score computed over');
  if (i < 0) return summary;
  const head = summary.slice(0, i);
  return totalModules > 0 ? `${head} Score computed over ${Math.max(0, totalModules - notCheckedCount)} of ${totalModules} checks.` : head;
}

module.exports = {
  customerSummary, classifyNotChecked, describeNotChecked, customerReason, summarizeNotChecked, allowedSentence };
