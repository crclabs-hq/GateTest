/**
 * Legal facts — the ONE place every legal / policy document gets its facts.
 *
 * Never type a domain, an e-mail address, a retention window, a vendor, or a
 * module list into a legal page. Import it from here. Where a fact is owned
 * by runtime code (session lifetime, telemetry opt-out, the modules the
 * hosted engine refuses to run) `tests/legal-facts.test.js` fails the suite
 * if this file drifts from the code — generated over typed.
 *
 * Plain CommonJS on purpose: importable by the Next pages (like site-url.js)
 * AND require()-able by node:test without a TS loader.
 *
 * Everything here was verified against the codebase on 2026-09-10, the
 * sub-processor, cookie and company facts on 2026-11-22, and the hardened
 * liability, arbitration and auth/replay facts on 2026-12-08. If a fact
 * below is NOT true of the code any more, fix the fact, not the page.
 */
const { SUPPORT_EMAIL, siteUrl, siteHost } = require('../lib/site-url');
const { PLATFORM_NAME, PLATFORM_ENTITY, PLATFORM_SITE_URL } = require('../lib/platform-config');
const { ADOPTION_RETENTION_MONTHS } = require('../lib/adoption-retention');

/** Trading name used in every document. Registered entity + postal address
 *  are supplied by the operator; until then documents identify the trading
 *  name and the e-mail contact only (never a placeholder string). */
const LEGAL_ENTITY = 'GateTest';
/** @type {string|null} */
const POSTAL_ADDRESS = null;

/**
 * The registered-company facts a legal notice (Impressum) and a corporate
 * compliance statement must carry. No company is registered yet (Craig
 * 2026-10-16), so every value is null and the two pages that need them stay
 * gated: not linked, not in the sitemap, and a 404 (`_pages.js`
 * `missingFacts`, tests/legal-policy-set.test.js). Fill these in the PR that
 * records the registration; nothing here is ever a guess or a stand-in.
 * @type {{ registeredName: string|null, registrationNumber: string|null, registeredOffice: string|null, countryOfRegistration: string|null, responsiblePerson: string|null, taxNumber: string|null, euRepresentative: string|null, ukRepresentative: string|null, complianceStatementApproved: string|null }}
 */
const COMPANY = {
  registeredName: null, // the exact name on the companies register
  registrationNumber: null, // e.g. the NZBN or company number
  registeredOffice: POSTAL_ADDRESS, // the registered office address
  countryOfRegistration: null,
  responsiblePerson: null, // a director or other person authorised to represent the company
  taxNumber: null, // GST / VAT number, when registered for one (optional)
  euRepresentative: null, // GDPR Art. 27 representative, when appointed (optional)
  ukRepresentative: null, // UK GDPR Art. 27 representative, when appointed (optional)
  // The ISO date on which the owner approved the statements on /legal/compliance
  // as true of the registered company. That page stays gated without it, so
  // recording the registration alone never publishes a compliance statement.
  complianceStatementApproved: null,
};
/** The COMPANY keys a legal notice cannot be published without. */
/**
 * Disk-level ("at rest") encryption of the database server. NOT VERIFIED:
 * the database is PostgreSQL on our own server since ADR-009, so no managed
 * provider's default applies, and nothing on record measures the box's disk.
 * While `verified` is false no public page may say "encrypted at rest" or
 * "encryption at rest" (tests/legal-policy-set.test.js). To make the claim:
 * encrypt the disk, measure it, set `verified: true` and name the measurement
 * in `source`.
 */
const AT_REST_ENCRYPTION = { verified: false, source: null };

const COMPANY_REQUIRED = ['registeredName', 'registrationNumber', 'registeredOffice', 'countryOfRegistration', 'responsiblePerson'];

const GOVERNING_LAW = 'New Zealand';
const VENUE = 'Auckland, New Zealand';
const ARBITRATION_SEAT = 'Auckland, New Zealand';

/** Rebuilt document set. Refunds keeps its own earlier date. */
const EFFECTIVE_DATE = '2026-09-10';
/** The 2026-12-08 hardened policy-set revision: the effective date of newly
 *  added policies and the "last updated" date of revised policies. */
const POLICY_SET_DATE = '2026-12-08';

/** Where security reports go (also public/.well-known/security.txt, which
 *  tests/legal-facts.test.js holds to the same mailbox). */
const SECURITY_CONTACT = SUPPORT_EMAIL;
/** Days we ask a reporter to give us before publishing (acceptable-use says the same). */
const DISCLOSURE_WINDOW_DAYS = 90;
/** Business days within which a security report is acknowledged (/trust says the same). */
const SECURITY_ACK_BUSINESS_DAYS = 5;

/** The conformance level the website is built towards. A target, not a certification. */
const ACCESSIBILITY_STANDARD = 'WCAG 2.1 Level AA';

/** Under this age we do not knowingly collect personal data (Privacy Policy "Children"); an account needs ACCOUNT_MINIMUM_AGE (Terms "Eligibility and Accounts"). */
const CHILD_AGE = 16;
const ACCOUNT_MINIMUM_AGE = 18;

/**
 * Service credits (SLA). Only subscriptions earn them, only for time the
 * public status page recorded as a major outage, and only as time added to
 * the subscription: never cash.
 */
const SLA_CREDIT_HOURS_PER_DAY = 24; // each full 24 h of recorded major outage in a calendar month earns one day
const SLA_CREDIT_CAP_DAYS = 30; // the most that one calendar month can earn
const SLA_CLAIM_WINDOW_DAYS = 30; // days after the month ends to ask for the credit

/**
 * Liability and dispute-resolution posture (hardened 2026-12-08 for NZ counsel
 * sign-off):
 *  - Paid self-serve Plans: strictly capped at actual Fees paid in the prior 12 months (no floor multiplier).
 *  - Free scans, Free CLI, Local MCP and Beta Features: US$0 to the fullest extent permitted by law,
 *    with a US$50 fallback only where a jurisdiction prohibits a zero cap.
 *  - Contractual limitation period: 1 year from accrual where lawful.
 *  - Mass-arbitration bellwether/batching thresholds to deter coordinated fee-weaponisation.
 */
const LIABILITY_FREE_CAP_USD = 0;
const LIABILITY_STATUTORY_FALLBACK_USD = 50;
const LIABILITY_LOOKBACK_MONTHS = 12;
const LIABILITY_CLAIM_LIMIT_YEARS = 1;
const MASS_ARBITRATION_THRESHOLD = 25;
const MASS_ARBITRATION_BELLWETHER_COUNT = 10;
const MASS_ARBITRATION_BATCH_SIZE = 25;
const DISPUTE_NOTICE_DAYS = 60;
const TELEMETRY_CONSENT_DAYS = 180;

/** Retention windows that are ENFORCED by code (each has a drift test). */
const SESSION_DAYS = 30; // customer-session.ts CUSTOMER_MAX_AGE_SECONDS
const OAUTH_STATE_MINUTES = 10; // api/auth/*/route.ts maxAge 600
const ADMIN_SESSION_DAYS = 7; // admin-session.ts SESSION_MAX_AGE_SECONDS
const SCAN_CLAIM_MINUTES = 60; // scan-claim.js CLAIM_MAX_AGE_SECONDS
const AUDIT_LOG_YEARS = 7; // audit-log-store.js DEFAULT_RETENTION_YEARS
const REPO_SNAPSHOT_SECONDS = 120; // gluecron-client.ts SNAPSHOT_TTL_MS
const AI_PROVIDER_RETENTION_DAYS = 30; // engine-models.js — standard retention, NOT zero-data-retention
// ADOPTION_RETENTION_MONTHS (imported above, not typed here): lib/adoption-retention.js, the window
// adoption-retention-job.js purges adoption_events to (Craig 2026-10-27: "privacy OK, 13 months retention").

/** Telemetry opt-outs honoured by the CLI / engine (scan-telemetry.js). */
const TELEMETRY_OPT_OUT_ENV = 'GATETEST_NO_TELEMETRY';
const TELEMETRY_OPT_OUT_CONFIG = '"telemetry": false';
/** The account key the uploader attaches to a telemetry upload (telemetry-uploader.js resolveUploadKey). */
const TELEMETRY_ACCOUNT_KEY_ENV = 'GATETEST_API_KEY';
/** Where the anonymous install id lives (src/core/install-id.js installIdFile; telemetry-notice.js says the same). */
const TELEMETRY_INSTALL_ID_PATH = '~/.gatetest/install-id';

/** Modules the HOSTED engine never runs on our infrastructure, because they
 *  would execute customer-controlled code (cli-engine-runner.js). Kept in
 *  sync by tests/legal-facts.test.js. */
const HOSTED_UNSAFE_MODULES = ['mutation', 'chaos', 'unitTests', 'integrationTests', 'e2e', 'lint'];

/**
 * @typedef {Object} SubProcessor
 * @property {string} name
 * @property {string} entity
 * @property {string} purpose
 * @property {string} data
 * @property {string} location
 * @property {'core'|'important'|'optional'} scope
 * @property {string} terms
 */

/** Every third party that processes customer data, with what it receives.
 *  "optional" entries only apply when the customer turns the feature on.
 *  @type {SubProcessor[]} */
const SUB_PROCESSORS = [
  { name: 'Anthropic', entity: 'Anthropic, PBC', purpose: 'AI analysis and auto-fix generation', data: "File contents, file paths and finding text for files being reviewed or fixed; prompts. Standard 30-day API retention; not used for model training under Anthropic's commercial terms.", location: 'United States', scope: 'core', terms: 'https://www.anthropic.com/legal/commercial-terms' },
  { name: 'Stripe', entity: 'Stripe, Inc.', purpose: 'Payments, subscriptions, billing portal', data: 'E-mail, payment card details (entered on Stripe-hosted pages, never on ours), tier, repository URL, module names and issue counts attached to the payment record.', location: 'United States', scope: 'core', terms: 'https://stripe.com/legal/dpa' },
  // Production reads and writes the box-local PostgreSQL on the Vultr server
  // (docs/handoff/LEDGER.json, read on the box 2026-11-13; /api/platform-status
  // `patch.postgres.running` reports the Ubuntu pgdg build, measured 2026-11-22).
  // The hosted project is not recorded as deleted (docs/ops/blocking-on-craig.json
  // `adr-009-retire-161`, done:false), so it stays listed, as what it now is,
  // until that step is done; delete this row in the same commit.
  { name: 'Neon', entity: 'Neon, Inc.', purpose: 'Former database host, being retired', data: 'A copy of the database as it stood when production moved to our own server in November 2026: account e-mail and git-host login, repository URLs, scan findings, payment identifiers, API keys, audit log. It receives no new data and is deleted when the retirement completes.', location: 'United States', scope: 'core', terms: 'https://neon.tech/dpa' },
  { name: 'Vultr', entity: 'The Constant Company, LLC', purpose: 'Production servers, the PostgreSQL database that runs on them, and the backup server', data: 'Everything processed by the application: account e-mail and git-host login, repository URLs, scan findings (messages, file paths, line numbers), payment identifiers, API keys and the audit log in the database; repository contents held on disk for the duration of a scan; encrypted database backups.', location: 'United States', scope: 'core', terms: 'https://www.vultr.com/legal/dpa/' },
  { name: 'Cloudflare', entity: 'Cloudflare, Inc.', purpose: 'Domain registration and DNS', data: 'DNS queries for our domain. Traffic is not proxied through Cloudflare.', location: 'United States', scope: 'core', terms: 'https://www.cloudflare.com/cloudflare-customer-dpa/' },
  { name: 'GitHub', entity: 'GitHub, Inc.', purpose: 'Git host, sign-in, GitHub App', data: 'Sign-in identity (login, e-mail), repository contents read for scanning, commit statuses, pull-request comments and auto-fix branches written back.', location: 'United States', scope: 'core', terms: 'https://docs.github.com/site-policy/privacy-policies/github-data-protection-agreement' },
  { name: 'Merjax', entity: 'Merjax', purpose: 'Alternative git host (formerly Gluecron)', data: 'Push events, repository contents read for scanning, scan results written back. Only when you connect a Merjax repository.', location: 'New Zealand / United States', scope: 'important', terms: 'https://merjax.com' },
  { name: 'Sentry', entity: 'Functional Software, Inc.', purpose: 'Error monitoring and optional opt-in session replay', data: 'Error reports with request URL and error details (sendDefaultPii disabled; no IP address or cookie attached; request bodies, source code, prompts, keys and cookies scrubbed before sending). Session replay is off by default and runs only if you explicitly opt in via the consent banner, with all text masked and all media blocked.', location: 'United States', scope: 'core', terms: 'https://sentry.io/legal/dpa/' },
  { name: 'OSV.dev', entity: 'Google LLC', purpose: 'Open-source vulnerability lookups for hosted scans (the cveFeed module)', data: 'Package ecosystem, name and pinned version for each dependency in the scanned repository\'s manifests and lockfiles. Never source code, file paths or repository names.', location: 'United States', scope: 'important', terms: 'https://osv.dev/' },
  { name: 'Resend', entity: 'Resend, Inc.', purpose: 'Transactional e-mail', data: 'Recipient e-mail address and message content (receipts, API keys, scan digests).', location: 'United States', scope: 'important', terms: 'https://resend.com/legal/dpa' },
  // Name, legal entity and site come from platform-config.js — the platform is
  // renamed (Vapron → Tallrig, 2026-09-14) and the Sync Rule requires this row
  // to change in the same commit as the copy; reading one definition makes that
  // automatic. The entity is the trading name "Tallrig": no company is
  // registered yet (Craig 2026-10-16), so a registered name arrives only via
  // NEXT_PUBLIC_PLATFORM_ENTITY (tests/legal-entity-unregistered.test.js).
  { name: PLATFORM_NAME, entity: PLATFORM_ENTITY, purpose: 'Live-URL scanning dispatch', data: 'Target URL, scan id and suite for website / WordPress URL scans only. Never repository contents.', location: 'United States', scope: 'important', terms: PLATFORM_SITE_URL },
  { name: 'OpenAI', entity: 'OpenAI, L.L.C.', purpose: 'Optional second-opinion consensus on Forensic-tier fixes', data: 'File contents and finding text for the files being fixed. Only when you opt in to consensus on a Forensic scan.', location: 'United States', scope: 'optional', terms: 'https://openai.com/policies/data-processing-addendum' },
  { name: 'Slack', entity: 'Slack Technologies, LLC', purpose: 'Scan notifications to a webhook you supply', data: 'Scan summaries (repository, verdict, counts).', location: 'United States', scope: 'optional', terms: 'https://slack.com/terms-of-service/data-processing' },
];

/**
 * @typedef {Object} CookieFact
 * @property {string} name
 * @property {'cookie'|'localStorage'} kind
 * @property {string} purpose
 * @property {string} duration
 * @property {boolean} essential
 */

/** Every cookie and browser-storage key the application sets. There are no
 *  advertising or cross-site tracking cookies. @type {CookieFact[]} */
const COOKIES = [
  { name: 'gatetest_customer', kind: 'cookie', purpose: 'Your signed-in session. Encrypted (AES-256-GCM) and signed; HttpOnly; SameSite=Lax; Secure.', duration: `${SESSION_DAYS} days`, essential: true },
  { name: 'gh_oauth_state / gl_oauth_state / goog_oauth_state / glc_oauth_state', kind: 'cookie', purpose: 'One-time anti-forgery token while you sign in with GitHub, GitLab, Google or Merjax.', duration: `${OAUTH_STATE_MINUTES} minutes`, essential: true },
  { name: 'glc_oauth_pkce', kind: 'cookie', purpose: 'One-time code verifier (PKCE) while you sign in with Merjax. Sent only to Merjax, once, to finish the sign-in; readable by no script.', duration: `${OAUTH_STATE_MINUTES} minutes`, essential: true },
  { name: 'gh_oauth_next / gl_oauth_next / goog_oauth_next / glc_oauth_next', kind: 'cookie', purpose: 'The page on this site to return you to after sign-in. A same-origin path only; never set when you came straight to /login.', duration: `${OAUTH_STATE_MINUTES} minutes`, essential: true },
  { name: 'gatetest_claim', kind: 'cookie', purpose: 'Set only when you press "Save this scan" on a free scan before signing in: a signed note of which result to add to your account once you have signed in. HttpOnly.', duration: `${SCAN_CLAIM_MINUTES} minutes`, essential: true },
  { name: 'gatetest_sentry_oauth_state', kind: 'cookie', purpose: 'One-time anti-forgery token, set only while you connect your own error-monitoring account to GateTest.', duration: `${OAUTH_STATE_MINUTES} minutes`, essential: true },
  { name: 'gatetest_admin_session / gatetest_admin_oauth_state / gt_admin / gt_admin_fresh / gt_console', kind: 'cookie', purpose: 'Operator console sign-in, its one-time sign-in token and its re-authentication for sensitive actions. Only set for GateTest staff.', duration: `Up to ${ADMIN_SESSION_DAYS} days`, essential: true },
  { name: 'gatetest-chat-history-v1', kind: 'localStorage', purpose: 'Keeps your on-site support chat transcript in your own browser: while you are signed in, in session storage for this tab only; signed out, in local storage. Cleared when you sign out. Never sent to us as a whole.', duration: 'Signed in: until you close the tab. Signed out: until you clear site data', essential: false },
  { name: 'gt-feedback:…', kind: 'localStorage', purpose: 'Remembers that you answered or dismissed the "was this useful?" prompt for a scan, so it is not shown again. Holds a timestamp only.', duration: 'Until you clear site data', essential: false },
  { name: 'gt_web_coverage:…', kind: 'localStorage', purpose: 'The module counts and score of your last website scan of an address, so the next scan of the same address can show what changed. Never sent to us.', duration: 'Until you clear site data', essential: false },
  { name: 'gatetest:save:…', kind: 'localStorage', purpose: 'Session storage, this tab only: keeps the free-scan result you chose to save so the page can show it again after you sign in.', duration: 'Until you close the tab', essential: false },
  { name: 'gatetest-telemetry-consent-v1', kind: 'localStorage', purpose: 'Stores your explicit opt-in or opt-out choice for optional masked Sentry session replay (off by default; all text masked and all media blocked if granted).', duration: `${TELEMETRY_CONSENT_DAYS} days`, essential: false },
];

/**
 * Incident times and the SLA service-credit arithmetic, beside the credit
 * constants above. `startedAt` / `endedAt` are full UTC timestamps, or null
 * (or absent) when the time was not recorded: a time is never guessed. The
 * credit is counted from these two fields, so a MAJOR incident cannot be
 * published as resolved without both. Pure. The incidents record is
 * validated by lib/public-status.js, which calls validateIncidentTimes.
 */
const isObject = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

const INCIDENT_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d+)?)?Z$/;

/** A recorded incident time in ms; null when not recorded; undefined when present but malformed. */
function incidentTime(value) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || !INCIDENT_TIMESTAMP.test(value)) return undefined;
  const t = Date.parse(value);
  return Number.isNaN(t) ? undefined : t;
}

/** How long an incident lasted, in ms; null unless both times are recorded. */
function incidentDurationMs(inc) {
  if (!isObject(inc)) return null;
  const started = incidentTime(inc.startedAt);
  const ended = incidentTime(inc.endedAt);
  return typeof started === 'number' && typeof ended === 'number' && ended >= started ? ended - started : null;
}

/** "45 min", "3 h 20 min", "2 days 4 h". */
function formatDuration(ms) {
  const totalMin = Math.max(0, Math.round(ms / 60_000));
  if (totalMin < 60) return `${totalMin} min`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  if (h < 48) return m ? `${h} h ${m} min` : `${h} h`;
  const d = Math.floor(h / 24);
  return h % 24 ? `${d} days ${h % 24} h` : `${d} days`;
}

/**
 * Recorded major-outage time inside one UTC calendar month, in ms: the number
 * the SLA's service credit is counted from. Only resolved or ongoing MAJOR
 * incidents with a recorded start count; an ongoing one runs to `now`; time
 * outside the month is clipped; overlapping incidents count once. Malformed
 * entries count nothing.
 */
function majorOutageMs(data, year, month, now = Date.now()) {
  const list = isObject(data) && Array.isArray(data.incidents) ? data.incidents : Array.isArray(data) ? data : [];
  const from = Date.UTC(year, month - 1, 1);
  const to = Math.min(Date.UTC(year, month, 1), now);
  const spans = [];
  for (const inc of list) {
    if (!isObject(inc) || inc.impact !== 'major') continue;
    const started = incidentTime(inc.startedAt);
    if (typeof started !== 'number') continue;
    const recordedEnd = incidentTime(inc.endedAt);
    const ended = typeof recordedEnd === 'number' ? recordedEnd : inc.resolved === false ? now : null;
    if (ended === null) continue;
    const a = Math.max(started, from);
    const b = Math.min(ended, to);
    if (b > a) spans.push([a, b]);
  }
  // Overlapping incidents are one outage: merge the spans, then sum, so a
  // minute covered by two records is counted once.
  spans.sort((x, y) => x[0] - y[0]);
  let total = 0;
  let end = -Infinity;
  for (const [a, b] of spans) {
    if (b <= end) continue;
    total += b - Math.max(a, end);
    end = b;
  }
  return total;
}

/** Problems with one incident's startedAt / endedAt; empty means valid. */
function validateIncidentTimes(inc, at) {
  const problems = [];
  const started = incidentTime(inc.startedAt);
  const ended = incidentTime(inc.endedAt);
  if (started === undefined) problems.push(`${at}.startedAt: must be a full UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) or null`);
  if (ended === undefined) problems.push(`${at}.endedAt: must be a full UTC timestamp (YYYY-MM-DDTHH:MM:SSZ) or null`);
  if (typeof ended === 'number' && typeof started !== 'number') problems.push(`${at}.endedAt: an end needs a recorded start`);
  if (typeof ended === 'number' && typeof started === 'number' && ended < started) problems.push(`${at}.endedAt: is before startedAt`);
  if (typeof ended === 'number' && inc.resolved === false) problems.push(`${at}.endedAt: an ongoing incident has no end yet`);
  if (inc.impact === 'major' && inc.resolved === true && (typeof started !== 'number' || typeof ended !== 'number')) {
    problems.push(`${at}: a resolved major incident needs startedAt and endedAt (the SLA credit is counted from them)`);
  }
  return problems;
}

module.exports = {
  validateIncidentTimes, incidentDurationMs, formatDuration, majorOutageMs,
  AT_REST_ENCRYPTION,
  SUPPORT_EMAIL, siteUrl, siteHost,
  LEGAL_ENTITY, POSTAL_ADDRESS, GOVERNING_LAW, VENUE, ARBITRATION_SEAT,
  EFFECTIVE_DATE, LIABILITY_FREE_CAP_USD, LIABILITY_STATUTORY_FALLBACK_USD, LIABILITY_LOOKBACK_MONTHS,
  LIABILITY_CLAIM_LIMIT_YEARS, MASS_ARBITRATION_THRESHOLD, MASS_ARBITRATION_BELLWETHER_COUNT,
  MASS_ARBITRATION_BATCH_SIZE, DISPUTE_NOTICE_DAYS, TELEMETRY_CONSENT_DAYS,
  COMPANY, COMPANY_REQUIRED, POLICY_SET_DATE, SECURITY_CONTACT, DISCLOSURE_WINDOW_DAYS, SECURITY_ACK_BUSINESS_DAYS,
  ACCESSIBILITY_STANDARD, CHILD_AGE, ACCOUNT_MINIMUM_AGE, SLA_CREDIT_HOURS_PER_DAY, SLA_CREDIT_CAP_DAYS, SLA_CLAIM_WINDOW_DAYS,
  SESSION_DAYS, OAUTH_STATE_MINUTES, ADMIN_SESSION_DAYS, SCAN_CLAIM_MINUTES, AUDIT_LOG_YEARS,
  REPO_SNAPSHOT_SECONDS, AI_PROVIDER_RETENTION_DAYS, ADOPTION_RETENTION_MONTHS,
  TELEMETRY_OPT_OUT_ENV, TELEMETRY_OPT_OUT_CONFIG, TELEMETRY_ACCOUNT_KEY_ENV, TELEMETRY_INSTALL_ID_PATH,
  HOSTED_UNSAFE_MODULES, SUB_PROCESSORS, COOKIES,
};
