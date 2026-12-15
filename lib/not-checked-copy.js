'use strict';

const { stripWorkRoot, relativiseWorkPaths } = require('./work-root');
// The hosted engine's own not-checked reasons (scan-memory-budget.js, the one definition) are authored sentences: they pass the allowlist whole.
const { ENGINE_REASONS } = require('./scan-memory-budget');
const ENGINE_SENTENCES = new Set(Object.values(ENGINE_REASONS).map((r) => r.text));

/**
 * What a customer may read about a check that did not run: ONE definition (Doctrine #4), imported by every renderer of a
 * not-checked reason. The raw reason (a browser banner with the box's cache path, install instructions, measured on
 * production 2026-11-22) is for operators. The page gets the sentence of the structured kind the producing module set
 * (`reasonKind`, not-checked-kinds.json: src/core/not-checked.js); the words of a reason are never read for a class, so
 * a kind that is missing or not on the list prints only that it was not checked. Pure: the browser bundle imports it.
 */
const PHRASES = Object.freeze(require('./not-checked-kinds.json'));
const KIND_OF_PHRASE = new Map(Object.entries(PHRASES).map(([k, text]) => [text, k]));
const UNAVAILABLE = 'unavailable';

/** A kind on the closed list, else the neutral one. */
function kindOf(kind) {
  return typeof kind === 'string' && Object.prototype.hasOwnProperty.call(PHRASES, kind) ? kind : UNAVAILABLE;
}

/** The count line of one kind ("10 browser checks did not run on this scan"). */
function countSentence(kind, n) {
  const checks = `check${n === 1 ? '' : 's'}`;
  if (kind === 'browser') return `${n} browser ${checks} did not run on this scan`;
  if (kind === UNAVAILABLE) return `${n} ${checks} could not be made on this scan`;
  return `${n} ${checks} could not be made on this scan: ${PHRASES[kind]}`;
}

/**
 * THE ALLOWLIST: the only reason texts that reach a page as themselves, each a sentence we author, matched whole and rebuilt
 * from validated slots. Anything else becomes its class sentence (a denylist of internals cannot be complete; a closed list can).
 */
const GRADE_CHECKS = 'security headers|cookie|accessibility';
const ALLOWED = Object.freeze([
  { re: /^(?:NOT CHECKED: )?produced no checks$/, out: () => PHRASES['no-checks'] },
  // The crash-class sentence (customerCrash below): authored, so a renderer that passes it through customerReason keeps it.
  { re: /^stopped with an internal error$/, out: () => 'stopped with an internal error' },
  { re: /^(?:reached its work limit before finishing|could not read part of its input)$/, out: (m) => m[0] },
  { re: /^the site blocked the scanner$/, out: () => 'the site blocked the scanner' },
  // The WordPress probes (src/modules/wp-*.js, wp-probe-judge.js): "<module>: NOT CHECKED — <reason>. <tail>"; the address in a redirect is dropped.
  { re: /\b(?:unknown paths answer HTTP ([45]\d\d)|the site answered HTTP ([45]\d\d) to unknown paths), so (?:the site|it) blocks or fails the scanner\b/, out: (m) => `the site answered HTTP ${m[1] || m[2]} to unknown paths, so it blocks or fails the scanner` },
  { re: /\ba bot-protection (?:block|interstitial) page answered\b|\bthe site rate-limited the scanner\b/, out: () => 'the site blocked the scanner' },
  { re: /\bevery path answers with a redirect\b/, out: () => 'every path answers with a redirect and redirects are not followed, so nothing was inspected' },
  { re: /\bthis site answers every address the same way\b/, out: () => 'this site answers every address the same way, so the address test cannot tell whether this path exists' },
  { re: /^this does not look like a WordPress site, so the WordPress-specific checks were not run$/, out: (m) => m[0] },
  { re: /\b(?:all \d{1,3} probes|both the [^\n]{1,40} probes)[^\n]{0,80}failed to complete\b|^Homepage fetch failed\b|\bthe homepage could not be read\b|^Could not fetch the homepage\b|^the site could not be reached or blocked the scanner$/, out: () => 'the site could not be reached or blocked the scanner' },
  { re: /^the site did not answer$/, out: () => 'the site did not answer' },
  { re: /^the page answered HTTP (\d{3}) \(blocked or an error page\), so it does not describe the site$/, out: (m) => `the page answered HTTP ${m[1]} (blocked or an error page), so it does not describe the site` },
  { re: /^the page could not be fetched$/, out: () => 'the page could not be fetched' },
  { re: /^no response timing was recorded for this page$/, out: () => 'no response timing was recorded for this page' },
  { re: /^no TLS handshake was attempted$/, out: () => 'no TLS handshake was attempted' },
  { re: /^no TLS handshake within (\d{1,3}) s$/, out: (m) => `no TLS handshake within ${m[1]} s` },
  // describeError() appends the socket error code in parentheses; the code is dropped, never shown.
  { re: /^the TLS handshake did not complete \([A-Za-z0-9_ .:-]{0,80}\)$/, out: () => 'the TLS handshake did not complete' },
  { re: /^(\d{1,6}) more parts not checked$/, out: (m) => m[0] },
  { re: /^the URL could not be parsed$/, out: () => 'the URL could not be parsed' },
  { re: /^the URL is not https, so there is no TLS to probe$/, out: () => 'the URL is not https, so there is no TLS to probe' },
  { re: /^the page content is an iframe that this scan did not fetch$/, out: () => 'the page content is an iframe that this scan did not fetch' },
  // cveFeed (src/modules/cve-feed.js): counts only.
  { re: /^(?:NOT CHECKED: )?(\d+) dependencies not queried \(deadline or failed batch\), (\d+) advisories without detail(?:; no vulnerability found in the \d+ queried)?$/, out: (m) => `${m[1]} dependencies not queried (deadline or failed batch), ${m[2]} advisories without detail` },
  { re: /^(?:NOT CHECKED: )?(\d+) advisories without detail$/, out: (m) => `${m[1]} advisories without detail` },
  // The budget cut's own reason (web-scan-budget): digits only.
  { re: /^budget exhausted after (\d{1,5}(?:\.\d{1,3})?) s$/, out: (m) => `budget exhausted after ${m[1]} s` },
  // The runtime-pass explanation (web-runtime-reasons.js), one fixed sentence per reason code.
  { re: /^Runtime checks \(real-browser errors, headers under load\) were not run: (the live-browser worker is not switched on for this deployment yet|the scan ran out of time before the live-browser worker could be started|the live-browser worker did not report back within the time limit|the live-browser worker did not answer in time|the live-browser worker could not be reached|the live-browser worker refused the job \(HTTP \d{3}\)|it could not be started this time)\.$/, out: (m) => `Runtime checks (real-browser errors, headers under load) were not run: ${m[1]}.` },
  // The sentence customerCoverageReason() builds; matched so routing it twice is harmless.
  { re: /^the git host answered HTTP (\d{3})$/, out: (m) => `the git host answered HTTP ${m[1]}` },
  { re: new RegExp(`^the (${GRADE_CHECKS}) check (did not finish|did not run|did not report a result|failed to run|was skipped)$`), out: (m) => `the ${m[1]} check ${m[2]}` },
  // Continuous-tier MAX_DIFF_FILES circuit breaker (src/core/diff-size-breaker.js): counts only.
  { re: /^Push touches (\d{1,7}) files, exceeding the Continuous-tier MAX_DIFF_FILES limit of (\d{1,7})\.$/, out: (m) => `Push touches ${m[1]} files, exceeding the Continuous-tier MAX_DIFF_FILES limit of ${m[2]}.` },
  { re: /^Push file list exceeded traversal limits and was truncated before diff size could be verified against the Continuous-tier MAX_DIFF_FILES limit of (\d{1,7})\.$/, out: (m) => `Push file list exceeded traversal limits and was truncated before diff size could be verified against the Continuous-tier MAX_DIFF_FILES limit of ${m[1]}.` },
]);

/**
 * Authored skip sentences (scan-modules/*.ts, gate-status.js, api/scan/fix/route.ts), matched whole and
 * case-insensitively; the value is the CANONICAL text a page prints, never the input.
 * Reasons that name a variable or a vendor are mapped to a neutral sentence here.
 */
/** The /account EU readiness card's own authored sentences (account-eu-readiness.js imports them): matched whole like the rest. */
const EU_CARD_REASONS = Object.freeze({
  noEmail: 'No verified e-mail on this session.', unreadable: 'Your scans could not be read, so nothing is shown as passed. Try again shortly.',
  noScan: 'No finished scan on this account yet, so every item is not checked.', noResult: 'Your newest scan has no readable stored result, so no card is drawn from it.', notOwned: 'None of your finished scans is of a repository this account is shown to own (install the GitHub App on it), so no card is drawn.',
});
const ALLOWED_SKIPS = new Map([
  ...[
    'no .github/workflows/*.yml files found',
    'no dependencies or lifecycle scripts to inspect',
    'no Dockerfile, Kubernetes manifest, or Terraform file found',
    'No eligible source files for AI review',
    'no files referenced auth primitives (jwt/session/bcrypt/cookie/password)',
    'no files to analyse',
    'no files to inspect',
    'no JSX/TSX files to inspect',
    'no link-bearing files found',
    'no lintable source files',
    'no non-test source files to inspect',
    'no package.json at repo root',
    'no readable files to parse',
    'no source files to analyse',
    'no source files to inspect',
    'no SQL migration files found',
    'no test files found',
    'repo tree empty',
    // site-grade.js and the module-end event's fallbacks.
    'no live page was fetched for this scan',
    'not checked',
    'the check failed to finish',
    'not part of this tier',
    'the request carried no original file contents to analyse',
    'it is computed from the pair review, which failed',
    'this run produced no result for it',
    // gate-verdict.js neutralReason(): the vendor-neutral sentence for a missing AI provider.
    'AI review is not configured for this scan',
    ...Object.values(EU_CARD_REASONS),
  ].map((t) => [t.toLowerCase(), t]),
  // The time budget cut the module (BUDGET_SKIP_REASON in src/core/gate-status.js).
  ['scan time budget exceeded', PHRASES.budget],
  // scan-modules/ai.ts names a variable and a vendor; the page says neither.
  ['anthropic_api_key not set — ai review skipped', 'AI review was not available on this scan'],
]);

/**
 * The typed git-host read messages (gluecron-client.ts GitHostReadError and the ping refusal), authored with
 * slots only: a repository slug, an HTTP status, a ref label. A free `detail` after a status is dropped.
 */
const SLUG = '([\\w.-]{1,100}\\/[\\w.-]{1,100})';
const GIT_HOST_MESSAGES = [
  { re: new RegExp(`^The git host rejected the credential supplied for ${SLUG} \\(HTTP (\\d{3})\\): check that it still has access to this repository$`), out: (m) => `The git host rejected the credential supplied for ${m[1]} (HTTP ${m[2]}): check that it still has access to this repository` },
  { re: new RegExp(`^GateTest could not read ${SLUG} just now: its own access to the git host was refused\\. This is on our side, not a problem with your repository or your credentials, and the scan is being retried$`), out: (m) => `GateTest could not read ${m[1]} just now: its own access to the git host was refused. This is on our side, not a problem with your repository or your credentials, and the scan is being retried` },
  { re: new RegExp(`^${SLUG} is not readable with the access this scan has: it is private or access was not granted\\. Sign in as the repository's owner, or install the GateTest App on it$`), out: (m) => `${m[1]} is not readable with the access this scan has: it is private or access was not granted. Sign in as the repository's owner, or install the GateTest App on it` },
  { re: new RegExp(`^GateTest has no git-host credential configured, so it could not read ${SLUG}: this is our configuration, not your repository$`), out: (m) => `GateTest has no git-host credential configured, so it could not read ${m[1]}: this is our configuration, not your repository` },
  { re: new RegExp(`^The git host answered (HTTP \\d{3}|an unusable response)(?: \\([^)]{0,200}\\))? while reading ${SLUG}: a problem on the host, not a problem with your repository$`), out: (m) => `The git host answered ${m[1]} while reading ${m[2]}: a problem on the host, not a problem with your repository` },
  { re: new RegExp(`^The git host could not be reached while reading ${SLUG} \\([^)]{0,200}\\): not a problem with your repository$`), out: (m) => `The git host could not be reached while reading ${m[1]}: not a problem with your repository` },
  { re: new RegExp(`^The repository ${SLUG} is readable but the tree at (the default branch head|commit sha [0-9a-fA-F]{7,40}|branch name [\\w./-]{1,100}) was refused or not found \\(HTTP (\\d{3})\\)$`), out: (m) => `The repository ${m[1]} is readable but the tree at ${m[2]} was refused or not found (HTTP ${m[3]})` },
  { re: new RegExp(`^repository not found on Gluecron \\(check the owner and name\\): ${SLUG}$`), out: (m) => `repository not found on Gluecron (check the owner and name): ${m[1]}` },
  { re: /^repository not found \(check the owner and name\)$/, out: () => 'repository not found (check the owner and name)' },
  { re: /^repository or ref not found \(check the owner, name and ref\)$/, out: () => 'repository or ref not found (check the owner, name and ref)' },
];
const NOT_CHECKED_TAIL = ' (not checked: no findings were produced about this repository)';
const NOT_CHECKED_TAIL_RE = ' \\(not checked: no findings were produced about this repository\\)';

/** The rebuilt sentence when the reason is on the allowlist, else null. */
function allowedSentence(reason) {
  if (typeof reason !== 'string') return null;
  const t = reason.trim();
  if (t.length === 0 || t.length > 700) return null;
  // Idempotent: a class phrase this module already produced (stored in a row, or routed twice) is itself.
  if (Object.values(PHRASES).includes(t)) return t;
  if (ENGINE_SENTENCES.has(t)) return t;
  const canonical = ALLOWED_SKIPS.get(t.toLowerCase());
  if (canonical) return canonical;
  for (const g of GIT_HOST_MESSAGES) { const gm = g.re.exec(t); if (gm) return g.out(gm); }
  // "Cannot access [repository ]<slug>: <typed message>[ (not checked: ...)]" (scan-executor.ts composes it).
  const composed = new RegExp(`^Cannot access (?:repository )?${SLUG}: (.+?)(${NOT_CHECKED_TAIL_RE})?$`).exec(t);
  if (composed) {
    const inner = GIT_HOST_MESSAGES.map((g) => { const im = g.re.exec(composed[2]); return im ? g.out(im) : null; }).find(Boolean);
    if (inner) return `Cannot access ${composed[1]}: ${inner}${composed[3] ? NOT_CHECKED_TAIL : ''}`;
  }
  if (/^AI review /i.test(t)) return 'AI review was not available on this scan';
  for (const a of ALLOWED) {
    const m = a.re.exec(t);
    if (m) return a.out(m);
  }
  return null;
}

/**
 * The one sentence a page may print for a reason: an allowlisted authored sentence, rebuilt from validated slots, else
 * the sentence of its structured kind, else the neutral one. `fallbackKey` 'failed' says that something broke: with no
 * kind that is all it says. The second argument (the module id) is kept for its callers and is not read.
 * @param {unknown} reason @param {unknown} [_module] @param {string} [fallbackKey] @param {unknown} [kind] the check's `reasonKind`
 */
function customerReason(reason, _module, fallbackKey, kind) {
  const own = allowedSentence(reason);
  const key = kindOf(kind);
  if (own && own !== PHRASES[UNAVAILABLE] && (own !== 'not checked' || key === UNAVAILABLE)) return own; // neutral text never hides a known kind
  return key === UNAVAILABLE && fallbackKey === 'failed' ? PHRASES[failureClass(reason)] : PHRASES[key];
}

/** Part-of-job marker words the engine writes without a `reasonKind` yet (work/time budget, unread input). */
function partialPhrase(t) {
  if (typeof t !== 'string') return null;
  if (/work budget/i.test(t)) return 'reached its work limit before finishing';
  if (/time budget/i.test(t)) return PHRASES.timeout;
  return /could not be (?:parsed|read|analysed)|history not read|is not read yet|no readable lockfile|could be read from it|checks incomplete|characters were skipped/i.test(t) ? 'could not read part of its input' : null;
}

/** Every not-checked reason of one module, as distinct customer sentences; its own output passes unchanged. */
function customerNotChecked(m, fallbackKey) {
  const hasParts = Array.isArray(m.notCheckedReasons) && m.notCheckedReasons.length > 0;
  const kinds = Array.isArray(m.notCheckedKinds) ? m.notCheckedKinds : null;
  const items = hasParts ? m.notCheckedReasons.map((t, i) => [t, kinds ? kinds[i] : (i === 0 ? m.skipReason : undefined)]) : [[m.notChecked || m.reason, m.skipReason]];
  return [...new Set(items.flatMap(([t, k]) => { const s = String(t).split('; '); return s.length > 1 && s.every(allowedSentence) ? s.map(allowedSentence) : [(kindOf(k) === UNAVAILABLE && hasParts && partialPhrase(t)) || customerReason(t, m.name, fallbackKey, k)]; }))].join('; ');
}

/**
 * The class of a thrown error, the one text with no producing module to set a kind: a time limit, the memory limit, or
 * a failure. Only a FAILURE is classified; a check that says it could not look is not (it has a kind).
 */
function failureClass(raw) {
  const text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : '';
  if (/\btimed out\b|\btimeout\b|\btime limit\b/i.test(text)) return 'timeout';
  return /\bout of memory\b|\bENOMEM\b/i.test(text) ? 'memory' : 'failed';
}

/**
 * A crashed module as a customer sentence: "timed out before finishing", "ran out of memory" or "stopped with an
 * internal error"; the raw text (a stack head, a message, a path) is never returned.
 * @param {unknown} raw a string, an Error or anything else (true, undefined)
 */
function customerCrash(raw) {
  const key = failureClass(raw);
  return key === 'failed' ? 'stopped with an internal error' : PHRASES[key];
}

/** Group the not-checked list into one line per kind, largest first. @param {Array<{module?:string, reason?:string, kind?:string}>|null|undefined} list @returns {Array<{key:string, count:number, text:string}>} */
function summarizeNotChecked(list) {
  const counts = new Map();
  for (const n of Array.isArray(list) ? list : []) {
    // A list that already went through customerNotCheckedList holds the kind's own sentence, matched whole.
    const key = n && kindOf(n.kind || KIND_OF_PHRASE.get(n.reason));
    if (n) counts.set(key, (counts.get(key) || 0) + 1);
  }
  return [...counts.entries()]
    .map(([key, count]) => ({ key, count, text: countSentence(key, count) }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key));
}

/** The sentences src/core/coverage-reason.js authors, matched whole (counts and one of its causes, no host text). */
const COVERAGE_SENTENCE = /^(?:\d{1,7} of \d{1,7} files read|only part of the repository was read) \((?:per-scan file cap of \d{1,7}|scan workspace size cap: \d{1,7} files were not written to the workspace|the repository archive ended early, so files after that point were not read|the archive size limit was reached|the archive reader reached its file limit|the whole-repository archive could not be read, and one-by-one reads are limited|the git host listed only part of the repository|the git host read was cut short or some files could not be read)\)$|^the result was over the size limit, so some details are not shown$/;
/**
 * Why a hosted read covered only part of the repository (the archive fallback's cause). The cause is a
 * fetch error's own text; the page gets the HTTP status when one is named, else the class sentence.
 */
function customerCoverageReason(reason) {
  const text = typeof reason === 'string' ? reason : '';
  if (COVERAGE_SENTENCE.test(text)) return text;
  const m = /(?:\bHTTP\s+|\banswered\s+|\bstatus\s+|\()([45]\d\d)\b/i.exec(text);
  return m ? `the git host answered HTTP ${m[1]}` : customerReason(text, undefined, 'failed');
}

/**
 * The customer wording of a stored result's coverage cause (src/core/coverage-reason.js). A row stored before `coverageReasonKind` existed has a reason
 * and no kind: it was always the archive fallback (raw host error text).
 * @returns {{text:string, short:string, cause:string}|null}
 */
function customerCoverageCause(scanResult) {
  const raw = scanResult && typeof scanResult.coverageReason === 'string' ? scanResult.coverageReason : '';
  if (!raw) return null;
  const text = customerCoverageReason(raw);
  const kind = scanResult.coverageReasonKind;
  const archive = !kind || kind === 'archive-fallback';
  // The report already prints "N of M files read" beside the cause, so an authored sentence gives only its parenthetical.
  const authored = archive ? null : /^[^()]*\(([^()]{1,200})\)$/.exec(text);
  const short = authored ? authored[1] : text.slice(0, 240);
  return { text, short, cause: archive ? `the whole-repository archive was not used: ${text.slice(0, 200)}` : short };
}

/**
 * The root-cause block of a red run (src/core/root-cause.js), by allowlist: the authored shapes pass with
 * only validated slots (a module id, counts); a crashed or timed-out module keeps its id and class; any other
 * wording becomes the class sentence.
 */
function customerRootCause(rootCause) {
  if (!rootCause || typeof rootCause !== 'object') return rootCause;
  // Only the fields the comment renders survive; `why` is coerced to a string.
  const base = { class: rootCause.class, since: rootCause.since, replay: rootCause.replay, hits: rootCause.hits };
  const why = String(rootCause.why == null ? '' : rootCause.why);
  return customerRootCauseWhy(base, why);
}

function customerRootCauseWhy(rootCause, why) {
  const config = /^config error: ([\w-]{1,60}) — /.exec(why);
  if (config) return { ...rootCause, why: `config error: ${config[1]} — the module could not complete on this scan` };
  const budget = /^budget-limited: ([\w-]{1,60}) — /.exec(why);
  if (budget) return { ...rootCause, why: `budget-limited: ${budget[1]} — the module timed out before finishing` };
  const found = /^(\d{1,6}) new ([\w-]{1,60}) findings?( in files changed by this diff)?$/.exec(why);
  if (found) return { ...rootCause, why: `${found[1]} new ${found[2]} finding${found[1] === '1' ? '' : 's'}${found[3] || ''}` };
  const tests = /^unit tests: (\d{1,6}) failing, /.exec(why);
  if (tests) return { ...rootCause, why: `unit tests: ${tests[1]} failing` };
  if (why === 'unknown — gate blocked with no classified cause') return { ...rootCause, why };
  return { ...rootCause, why: customerReason(why, undefined, 'failed') };
}

const FAILED_SENTENCE = 'This scan could not complete.';

/** The authored cut sentences (src/core/gate-status.js, gate-verdict.js), numeric slots only; a glyph may lead. */
const CUT_SENTENCES = [
  /^\S{1,3} Partial: \d{1,6} of \d{1,6} modules? ran(?:, and a finding in them blocks| and none blocked); \d{1,6} never started before (?:the \d{1,5}s budget|the budget) ran out — this is not a pass\.$/,
  /^\S{1,3} Not checked: (?:the \d{1,5}s budget|the budget) ran out before any of \d{1,6} modules? started — nothing was inspected, this is not a pass\.$/,
  /^\S{1,3} Partial: \d{1,6} of \d{1,6} files could not be read from the git host(?: \((?:HTTP )?\d{3} x\d{1,6}(?:, (?:HTTP )?\d{3} x\d{1,6})*\))? — findings cover only the files that were read, this is not a pass(?: · retrying the unread files)?\.$/,
  /^\S{1,3} Not checked: none of \d{1,6} files could be read from the git host(?: \((?:HTTP )?\d{3} x\d{1,6}(?:, (?:HTTP )?\d{3} x\d{1,6})*\))? — nothing was inspected, this is not a pass(?: · retrying the unread files)?\.$/,
];

/**
 * The summary line of a stored scan row (dashboard, /api/scan/status). Only authored numeric forms pass: "N modules,
 * M issues" and, after a dash, the cut sentences above; a tail that is anything else is dropped (the counts stay). A
 * failed run's summary is the sentence customerReason produced at write time (an allowlisted one passes); a row stored
 * before that fix may hold the engine's raw text, which becomes the standalone failure sentence.
 */
function customerScanSummary(summary) {
  const t = typeof summary === 'string' ? summary.trim() : '';
  const m = /^(\d{1,6}) modules?, (\d{1,6}) issues?(?: — (.{1,600}))?$/.exec(t);
  if (m) {
    const head = `${m[1]} module${m[1] === '1' ? '' : 's'}, ${m[2]} issue${m[2] === '1' ? '' : 's'}`;
    if (!m[3]) return head;
    const sentences = m[3].split(/(?<=\.) (?=\S)/);
    return sentences.every((x) => CUT_SENTENCES.some((re) => re.test(x))) ? `${head} — ${m[3]}` : head;
  }
  return standalone(allowedSentence(t));
}

/** A class phrase is a fragment ("could not complete on this scan"); shown on its own it becomes a sentence with a subject. */
function standalone(sentence) {
  return !sentence || Object.values(PHRASES).includes(sentence) ? FAILED_SENTENCE : sentence;
}

/** A failure shown on its own (a page, an API `error`): an allowlisted sentence, else the standalone sentence. */
function customerFailure(reason) {
  return standalone(allowedSentence(typeof reason === 'string' ? reason : ''));
}

/** A not-checked list as it leaves the box: each reason is the customer sentence (the raw one is the operator's). */
function customerNotCheckedList(list) {
  return (Array.isArray(list) ? list : []).map((n) => ({ module: n && n.module, reason: customerReason(n && n.reason, n && n.module, undefined, n && n.kind) }));
}

/** The free module-checks list: a not-checked entry's reason is mapped. */
function customerModuleChecks(list) {
  return (Array.isArray(list) ? list : []).map((m) => (m && m.status === 'not-checked' ? { ...m, reason: customerReason(m.reason, m.module, undefined, m.kind) } : m));
}

/** A path in the customer's repository: relative, no `..`, and none of the places a server keeps its own files. */
const FORBIDDEN_LOCATION = /(^|[\s(`'"=])(\/|~|[A-Za-z]:[\\/])|\/(var|tmp|home|opt|etc|usr|root|proc)\/|node_modules\/\.cache|\.\.\//;
const KNOWN_EXTENSIONS = new Set(['js', 'jsx', 'ts', 'tsx', 'mjs', 'cjs', 'json', 'py', 'go', 'rs', 'java', 'rb', 'php', 'cs', 'kt', 'swift', 'md', 'yml', 'yaml', 'toml', 'css', 'scss', 'html', 'sql', 'sh', 'tf', 'xml', 'lock', 'txt', 'vue', 'svelte', 'c', 'h', 'cpp', 'hpp', 'env', 'ini', 'cfg', 'gradle', 'dockerfile']);
/** A path segment that is a credential's shape (the secrets module's known prefixes) or a long token with no dot. */
const CREDENTIAL_SEGMENT = /^(?:sk|pk|rk)_(?:live|test)_|^gh[pousr]_|^github_pat_|^xox[abprs]-|^AKIA[0-9A-Z]{12,}|^AIza[\w-]{20,}|^eyJ[\w-]{10,}|^glpat-|^npm_[A-Za-z0-9]{20,}/;
function isRepoRelativePath(p) {
  if (typeof p !== 'string' || p.length > 200 || !/^[\w@.+-]+(?:\/[\w@.+-]+)*$/.test(p) || FORBIDDEN_LOCATION.test(p) || p.startsWith('.cache')) return false;
  const segments = p.split('/');
  if (segments.some((seg) => seg === '..' || seg === '.' || CREDENTIAL_SEGMENT.test(seg) || (seg.length > 64 && !seg.includes('.')))) return false;
  // A file path has a directory or a known file extension; a bare word or token is not one.
  const ext = (segments[segments.length - 1].split('.').pop() || '').toLowerCase();
  return segments.length > 1 || (segments[0].includes('.') && KNOWN_EXTENSIONS.has(ext)) || /^(?:Dockerfile|Makefile|LICENSE)$/.test(segments[0]);
}

/**
 * The only two places a customer's finding can name that are OUR box: segment-exact, so `/opt/gatetest-clone/x` and
 * `/var/lib/gatetest-data/db` are the customer's own and pass verbatim. Finding text is otherwise the customer's
 * content (a stack trace in their fixture, a finding about `node:internal/errors`) and is never pattern-tested.
 */
const BOX_PREFIX = /(?:^|[\s(`'"=:,[])\/(?:opt|var\/lib)\/gatetest(?![\w.-])/;
function leaksInternals(text) {
  return typeof text !== 'string' || BOX_PREFIX.test(text);
}

/**
 * A finding's `file`: relative, no NUL or newline, no `..` segment. Every other character is legal
 * (parentheses, brackets, `@`, spaces, dots, `+`, unicode): `app/(chat)/api/chat/route.ts`, `pages/[...slug].tsx`.
 */
function isFindingFilePath(p) {
  if (typeof p !== 'string' || p.length === 0 || p.length > 500) return false;
  if (/[\u0000\r\n]/.test(p) || p.startsWith('/') || p.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(p)) return false;
  return !p.split(/[\\/]/).includes('..');
}

/**
 * What a rule id IS, the one home (a positive check): `namespace[:rule[:file:line]]` where the namespace is one the engine
 * mints ids in (rule-namespaces.json, generated) and the rest is a short ASCII charset (plus the em dash) that cannot read as
 * a location, stack frame, URL, assignment, credential, address or mail. Else the caller shows the module id. NOT proven: behind
 * a real namespace the rest cannot be told from a customer's own relative path (`security:opt/x.js` passes); the guarantee there
 * is at the source, which sets a rule from constants and the customer's file or link text, never error text (tests pin the limit).
 * Measured: all 1,254 distinct real ids pass; 1 in 22,256 across 21 repos fails (`docs:readme-link:<(https`, KI 223).
 */
const RULE_NAMESPACES = new Set(require('./rule-namespaces.json'));
const RULE_CHARS = /^(?=.{1,180}$)[A-Za-z][\w-]*(?::[A-Za-z0-9 :\-*._/()[\]|@—'",+#]{0,178})?$/;
const NOT_A_RULE = new RegExp([
  '\\/\\/', '(?:^|[\\s(:=,[|"\'])\\/', '(?:^|[/\\s:])\\.\\.(?:\\/|$)', '\\/\\.\\/', ':\\d+:\\d+', ': ', '\\s{2}', '\\s$', '^at\\s', '\\sat [\\w$.]+ \\(',
  '(?:^|[\\s(/])node:[a-z]', '\\beyJ[\\w-]{8,}', '\\b[0-9a-fA-F]{32,}\\b', '\\b[0-9a-f]{8}-[0-9a-f]{4}-', '\\bBearer\\b', '\\d+\\.\\d+\\.\\d+\\.\\d+', '@[\\w-]+\\.[A-Za-z]{2,}\\b',
  '(?:sk|pk|rk)_(?:live|test)_|\\bgh[pousr]_|github_pat_|xox[abprs]-|AKIA[0-9A-Z]{12,}|AIza[\\w-]{20,}|glpat-|npm_[A-Za-z0-9]{20,}|\\bsk-',
].join('|'));
/** @param {unknown} rule */
function isRuleId(rule) {
  return typeof rule === 'string' && rule === rule.normalize('NFKC') && RULE_CHARS.test(rule) && RULE_NAMESPACES.has(rule.split(':')[0]) && !NOT_A_RULE.test(rule);
}
/** The rule a customer reads: the id when it is one, else the module id (a finding is never shown without a rule it can name), else nothing. @param {unknown} rule @param {unknown} module */
function customerRuleId(rule, module) {
  if (isRuleId(rule)) return rule;
  return typeof module === 'string' && /^[\w.-]{1,100}$/.test(module) ? module : undefined;
}

/** The detail lines our own runners write when a module could not finish (scan-modules/*.ts). */
const AUTHORED_DETAILS = new Set([
  'Module error: the module could not complete',
  'AI review network error',
  'AI review response parse failed',
]);

/**
 * One module detail line (a finding line the engine wrote about the customer's code): it passes unchanged unless it
 * names one of OUR two box prefixes; the real workspace root comes off. Empty or non-text, and our own runner's
 * "Module error: ..." wording, become the "could not complete" sentence.
 * @param {unknown} line @param {string|string[]} [workspaceRoot]
 */
function customerDetail(line, workspaceRoot) {
  if (typeof line !== 'string' || !line.trim()) return PHRASES.failed;
  const text = stripWorkRoot(line, workspaceRoot);
  if (AUTHORED_DETAILS.has(text)) return text;
  // "Module error: ..." / "Module failed: ..." is our own runner's wording for a module that crashed, never a finding about the customer's code.
  if (/^module (?:error|failed)\b/i.test(text)) return PHRASES.failed;
  return leaksInternals(text) ? PHRASES.failed : text;
}

const FIX_ERROR_LINE = /^(Could not generate|No regression test for|Skipped|Rejected|Rolled back|Withheld|Failed to fix) (\S{1,200})/;

/** The reasons the fix route itself writes after a path (api/scan/fix/route.ts, lib/fix validators), rebuilt from digit slots. */
const FIX_REASONS = [
  { re: /^file too large(?: \((\d{1,9}) bytes, limit (\d{1,9})\))?$/, out: (m) => (m[1] ? `file too large (${m[1]} bytes, limit ${m[2]})` : 'file too large') },
  { re: /^empty (?:response|output)$/, out: (m) => m[0] },
  { re: /^no changes produced$/, out: (m) => m[0] },
  { re: /^model refused$/, out: () => 'the fix was refused' },
  { re: /^likely truncation(?: \((\d{1,9})\/(\d{1,9}) chars\))?$/, out: (m) => (m[1] ? `likely truncation (${m[1]}/${m[2]} chars)` : 'likely truncation') },
  { re: /^the step did not complete$/, out: (m) => m[0] },
  // The fix-path screen's own sentence (lib/fix-path-screening.js NOT_APPLIED): authored, no variable slot.
  { re: /^(?:(?:attempt \d{1,2}: )?validation failed \()?not applied: the generated change contained what looks like a credential\)?$/, out: () => 'not applied: the generated change contained what looks like a credential' },
  { re: /^introduced (\d{1,4}) new findings?(?: — .{0,300})?$/, out: (m) => `introduced ${m[1]} new finding${m[1] === '1' ? '' : 's'}` },
];

/**
 * One line of a fix run's `errors`: "<Verb> <path> ...: <reason>". A repo-relative path stays; a path that is
 * absolute, `~`, a drive, a credential's shape or under a server directory is dropped with the line mapped
 * whole. The reason after the path passes only in the forms the fix route writes (above); any other text is
 * the "could not complete" sentence.
 */
function customerFixError(line, opts) {
  const text = typeof line === 'string' ? line : '';
  const m = FIX_ERROR_LINE.exec(text);
  const filePath = m ? m[2].replace(/:$/, '') : '';
  if (!m || !isRepoRelativePath(filePath)) return customerReason(text, undefined, 'failed');
  // "<verb> <path>: <reason>" has no qualifier to drop; "<verb> <path> (N attempts): <reason>" has one.
  const rest = m[2].endsWith(':') ? text.slice(m[0].length).trim() : text.slice(m[0].length).replace(/^[^:]*:\s*/, '');
  const known = FIX_REASONS.map((r) => { const rm = r.re.exec(rest.trim()); return rm ? r.out(rm) : null; }).find(Boolean);
  // In a Markdown body the path goes in a code span, so a path shaped like an @mention or a link pings and links nothing.
  const shown = opts && opts.markdown ? `\`${filePath}\`` : filePath;
  return `${m[1]} ${shown}: ${known || customerReason(rest, undefined, 'failed')}`;
}

/** The whole-scan failure messages our own /web routes and flow author for the visitor (matched whole). */
const SCAN_ERRORS = new Set([
  'Please paste a valid public website URL. Localhost and internal addresses are blocked.',
  'Network error — please try again.',
  'Scan failed. Please try a different URL.',
  'Scan errored mid-stream',
  'Unexpected scan failure',
  'auth must be an object',
  'auth.headers must be an object of header name → value',
  'auth.cookie must be a non-empty single-line string',
]);
const SCAN_ERROR_FALLBACK = "We couldn't complete this scan. Please try again in a minute.";

/**
 * The failure sentence the scan page shows when the whole scan errored. An authored message passes; the
 * engine's own text (a socket error, a path, "Scan failed: <message>") never does.
 */
function customerScanError(message) {
  const t = typeof message === 'string' ? message.trim() : '';
  if (SCAN_ERRORS.has(t)) return t;
  const http = /^Scan failed \(HTTP (\d{3})\)$/.exec(t);
  if (http) return `Scan failed (HTTP ${http[1]})`;
  return SCAN_ERROR_FALLBACK;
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
  PHRASES, EU_CARD_REASONS, kindOf, relativiseWorkPaths, stripWorkRoot, leaksInternals, isRuleId, customerRuleId, isFindingFilePath, isRepoRelativePath,
  FAILED_SENTENCE, customerFailure, customerNotCheckedList, customerModuleChecks, customerScanSummary, customerSummary, customerRootCause,
  customerCoverageReason, customerCoverageCause, customerScanError, customerDetail, customerFixError, customerCrash, customerNotChecked, customerReason, summarizeNotChecked, allowedSentence };
