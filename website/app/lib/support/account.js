'use strict';
/**
 * The signed-in customer's OWN account, read-only, as support facts
 * (Craig 2026-10-22: "answers plus the signed-in customer's OWN account,
 * read-only").
 *
 * The one input is the e-mail from the VERIFIED session cookie — the same
 * identity /api/dashboard uses (website/app/api/dashboard/route.ts). There
 * is no parameter for an account id, a customer id, an e-mail typed into the
 * chat, or anything else a request body could carry; the support routes
 * call this with the verified account's e-mail (lib/verified-account-core.js: the
 * address only when the sign-in provider verified it) and nothing else, and
 * tests/support-store.test.js proves an identifier in the input never
 * reaches a query.
 *
 * Read-only by construction: every statement here is a SELECT
 * (tests pin it). Facts carry ids under `own.` (engine.js OWN_FACT_PREFIX)
 * and their claims are computed by the one extractor, so a figure the
 * agent states from the account is cited like any other.
 *
 * What is read — the dashboard's own sources, nothing more:
 *   scans                     tier, status, score, date, repository (owner/name only);
 *                             `results` is read only to decide whether the score may be
 *                             shown (gate-verdict.js storedScoreForRead, GT-F.90) and is
 *                             never put in a fact
 *   continuous_subscriptions  status and the current period's end
 * Not read: payment details, API keys, tokens, other customers' rows.
 */

const { factClaims } = require('./numbers');
const { redactRepo } = require('../usage-ledger');
const subscriptionStore = require('../continuous-subscription-store');
const { storedGradeWithheldOf, storedScoreForRead, ungradedBadgeText } = require('../gate-verdict');
const { TenantScopeError, normalizeTenantId, withTenantTransaction } = require('../tenant-rls');

const RECENT_SCANS = 5;

function own(id, title, text) {
  const f = { id: `own.${id}`, topic: 'account', subject: 'own', names: ['my account', 'my scans', 'my subscription'], title, text, source: 'session account', url: '/dashboard' };
  return { ...f, claims: factClaims(f) };
}

function isoDay(v) {
  const d = v instanceof Date ? v : new Date(v);
  return Number.isNaN(d.getTime()) ? null : d.toISOString().slice(0, 10);
}

/**
 * What a scan row says about its health score. A completed scan that may not
 * wear a number (cut short by the time budget, nothing checked, or never
 * graded) says "not graded: partial / not checked", from the one stored-row
 * rule; a scan still pending or failed has no score to say and adds nothing.
 *
 * @param {{status?: string, score?: number|null, results?: unknown}} s
 * @returns {string}
 */
function scoreText(s) {
  if (storedGradeWithheldOf(s)) return `, not graded: ${ungradedBadgeText()}`;
  const score = storedScoreForRead(s);
  return score === null ? '' : `, health score ${score}`;
}

function buildScanQueries(sql, email) {
  return [
    sql`SELECT tier, status, score, repo_url, created_at, results
      FROM scans WHERE LOWER(customer_email) = ${email}
      ORDER BY created_at DESC LIMIT ${RECENT_SCANS}::int`,
    sql`SELECT COUNT(*)::int AS n FROM scans WHERE LOWER(customer_email) = ${email}`,
  ];
}

/**
 * @param {Function} sql
 * @param {string} sessionEmail the verified session's e-mail
 * @returns {Promise<{ email: string, facts: object[] }>}
 */
async function ownAccountFacts(sql, sessionEmail) {
  const opts = arguments.length > 2 && arguments[2] && typeof arguments[2] === 'object' ? arguments[2] : {};
  const requireRls = opts.requireRls === true;
  if (typeof sessionEmail !== 'string' || !sessionEmail.trim() || !sessionEmail.includes('@')) {
    throw new TenantScopeError('support account: a verified session e-mail is required');
  }
  const email = normalizeTenantId(sessionEmail);
  const useRls = requireRls || Boolean(sql && typeof sql.transaction === 'function');
  if (requireRls && (!sql || typeof sql.transaction !== 'function')) {
    throw new TenantScopeError('support account with requireRls requires a SQL client exposing .transaction().');
  }
  const facts = [own('email', 'The e-mail you are signed in with', `You are signed in as ${email}.`)];

  try {
    const [scans, counted] = useRls
      ? await withTenantTransaction(sql, email, (tx) => buildScanQueries(tx, email), { readOnly: true })
      : await Promise.all(buildScanQueries(sql, email));
    const n = counted && counted.length ? Number(counted[0].n) || 0 : 0;
    facts.push(own('scan_count', 'How many hosted scans your account has', `Your account has ${n} hosted scan${n === 1 ? '' : 's'} on record.`));
    if (scans && scans.length > 0) {
      const lines = scans.map((s) => {
        const repo = redactRepo(s.repo_url) || 'a repository';
        const score = scoreText(s);
        return `${isoDay(s.created_at) || 'undated'}: ${s.tier || 'unknown'} scan of ${repo}, status ${s.status || 'unknown'}${score}`;
      });
      facts.push(own('recent_scans', 'Your most recent hosted scans', `Your most recent scans: ${lines.join('; ')}.`));
    }
  } catch (err) {
    if (err instanceof TenantScopeError) throw err;
    // error-ok — said to the customer as a fact, never guessed around
    facts.push(own('scans_unavailable', 'Your scan history', 'Your scan history could not be read just now.'));
  }

  try {
    await subscriptionStore.ensureSchema(sql); // a database that never took a subscription has no table to read
    const subs = await sql`SELECT repo_url, status, current_period_end
      FROM continuous_subscriptions WHERE LOWER(customer_email) = ${email}
      ORDER BY updated_at DESC LIMIT 10`;
    if (subs.length === 0) {
      facts.push(own('continuous', 'Your Continuous subscriptions', 'Your account has no Continuous subscription.'));
    } else {
      const lines = subs.map((s) => {
        const end = isoDay(s.current_period_end);
        return `${redactRepo(s.repo_url) || 'your organisation'}: ${s.status}${end ? `, current period ends ${end}` : ''}`;
      });
      facts.push(own('continuous', 'Your Continuous subscriptions', `Your Continuous subscriptions: ${lines.join('; ')}.`));
    }
  } catch {
    // error-ok — said to the customer as a fact, never guessed around
    facts.push(own('continuous_unavailable', 'Your Continuous subscriptions', 'Your subscription status could not be read just now.'));
  }

  return { email, facts };
}

module.exports = { ownAccountFacts };
