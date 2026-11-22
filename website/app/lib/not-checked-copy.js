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

/** Shapes that must never reach a page: a path, a package-manager command, a tool banner, stack text. */
const INTERNALS = [
  /(^|[\s(])\/(?:[\w.-]+\/)+[\w.-]*/, // a unix path
  /\b[A-Za-z]:\\[\w\\.-]+/, // a windows path
  /\.cache|node_modules|ms-playwright/i,
  /\bnpx?\s|\bnpm\s+(i|install|run)\b|\bpnpm\b|\byarn\s+(add|install)\b|pip install/i,
  /playwright|puppeteer|chromium_headless|browserType\./i,
  /[\u2554-\u256C]|<3 /, // the box-drawing banner and its sign-off
  /\n|\r/,
  /\bat\s+[\w.<>]+\s*\(.*:\d+/, // a stack frame
  /\b(?:Error|TypeError|ReferenceError)\b:/,
  /\b(?:ECONN\w+|ENOTFOUND|EAI_AGAIN|ETIMEDOUT)\b/,
];

/** True when the text carries none of the internals above and is short enough to be a sentence. */
function isCustomerSafe(text) {
  if (typeof text !== 'string') return false;
  const t = text.trim();
  if (t.length === 0 || t.length > 160) return false;
  return !INTERNALS.some((re) => re.test(t));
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
 * A reason that is already a customer sentence (the grade's own "the page answered HTTP 403 ...",
 * "no TLS handshake was attempted") passes through; anything carrying an internal is mapped to its class.
 */
function customerReason(reason, moduleName) {
  return isCustomerSafe(reason) ? String(reason).trim() : describeNotChecked(reason, moduleName);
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

module.exports = { classifyNotChecked, describeNotChecked, customerReason, summarizeNotChecked, isCustomerSafe };
