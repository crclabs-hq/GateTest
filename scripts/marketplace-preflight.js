#!/usr/bin/env node
/**
 * GitHub Marketplace submission preflight.
 *
 * The first submission was rejected on 2026-05-14. A second rejection costs
 * another review cycle, so this script mechanically verifies everything a
 * GitHub reviewer actually looks at BEFORE the Submit-for-review click.
 *
 * Every check here exists because it was found broken in a real audit:
 *
 *   - Legal URLs are the first thing a reviewer opens. Ours were serving
 *     visible "[DRAFT — requires attorney review]" markers and a privacy
 *     policy naming its email sub-processor as "TBD".
 *   - The listing promises "runs automatically on every push" and "a commit
 *     status and PR comment". With CRON_SECRET unset, /api/webhook enqueues
 *     the scan and NOTHING drains the queue — the reviewer installs, pushes,
 *     and sees nothing at all. That is the most certain way to fail review.
 *   - PR comments post via the Issues comments API, which needs issues:write.
 *     The live app was granted contents/metadata/pull_requests/statuses only.
 *   - The module count in the listing is static, manually-pasted copy, and
 *     this repo has a documented history of that number going stale.
 *   - This script named the WRONG App as live (2026-08-05 to 2026-09-10) and
 *     never read the live App's events, description or homepage. Both fixed.
 *
 * Usage:  node scripts/marketplace-preflight.js [--base https://gatetest.io]
 * Exit 0 = safe to submit. Exit 1 = at least one BLOCKER. Exit 2 = nothing
 * failed but a check could not run (NOT CHECKED): not a pass.
 *
 * `gh`-dependent checks, and any URL the site did not answer, report NOT CHECKED
 * (exit 2, never READY TO SUBMIT) when gh is unavailable or unauthenticated:
 * silence is not a pass. `--urls` prints the App's Setup/Callback/Webhook URLs.
 */

'use strict';

const { execFileSync } = require('child_process');
const path = require('path');
const fs = require('fs');
// The public origin, never a literal (Bible: THE DOMAIN).
const { siteUrl } = require('../src/core/site-url.js');

const ROOT = path.resolve(__dirname, '..');
const BASE = (() => {
  const i = process.argv.indexOf('--base');
  return i > -1 && process.argv[i + 1] ? process.argv[i + 1].replace(/\/$/, '') : siteUrl();
})();

// The App's identity comes from the same file as its permissions, never re-typed.
// `gatetest-hq` / 3766251 / `crclabs-hq` is LIVE; `gatetesthq` / 3322634 is the STALE
// duplicate to retire (it was inverted here until 2026-09-10).
const {
  APP_PERMISSIONS, WEBHOOK_EVENTS, APP_SLUG, APP_ID, satisfies,
} = require('../src/core/github-app-permissions.js');
const STALE_APP_SLUG = 'gatetesthq';
const STALE_APP_ID = 3322634;

// The app can be installed on any of Craig's accounts, so probe the known
// candidates rather than betting on one, and let --org override.
const ORG_CANDIDATES = (() => {
  const i = process.argv.indexOf('--org');
  if (i > -1 && process.argv[i + 1]) return [process.argv[i + 1]];
  return ['crclabs-hq', 'ccantynz-alt', 'Gate-Test'];
})();

// Permissions: declared once in src/core/github-app-permissions.js (scope AND level);
// compare every scope at its level, never a write-only list (GT-F.92).

// The live module count, from the registry — the same source
// tests/module-count-sync.test.js polices the website against. Never typed.
const { BUILT_IN_MODULES } = require('../src/core/registry.js');
const LIVE_MODULE_COUNT = Object.keys(BUILT_IN_MODULES).length;

// Paid-plan language in the App's own description. The 2026-05-14 rejection
// cited exactly this; the live App still said "Pay per scan" and "Nuclear" on
// 2026-09-10 while this script printed OK.
const PAID_PLAN_RE = /pay per scan|subscription|\$\d|nuclear/i;

// Strings that must never appear in customer-facing legal copy.
// The legal routes are DISCOVERED from the page files under website/app/legal
// (the site's one route definition, lib/seo/static-routes.js, which also feeds
// the sitemap), never typed here: a new legal page is checked the day it exists.
const { sitemapStaticRoutes } = require('../website/app/lib/seo/static-routes.js');
function legalRoutes() {
  return sitemapStaticRoutes(path.join(ROOT, 'website', 'app')).filter((r) => r.startsWith('/legal/'));
}
const FORBIDDEN_LEGAL = [/\bDRAFT\b/i, /requires attorney review/i, /\bTBD\b/, /to be confirmed at launch/i];

// Env vars whose absence breaks a function the listing explicitly promises.
const REQUIRED_ENV = {
  CRON_SECRET: 'the scan queue is never drained — no commit status is EVER posted (listing claims scans run on every push)',
  RESEND_API_KEY: 'transactional email cannot send — MCP-tier key delivery and the billing portal silently fail',
};

const results = [];
function record(level, name, detail) {
  results.push({ level, name, detail });
  const tag = level === 'BLOCKER' ? '\x1b[31mBLOCK\x1b[0m'
    : level === 'WARN' ? '\x1b[33m WARN\x1b[0m'
      : level === 'SKIP' ? '\x1b[90m SKIP\x1b[0m'
        : level === 'NOT CHECKED' ? '\x1b[33m N/C \x1b[0m' : '\x1b[32m   OK\x1b[0m';
  console.log(`  ${tag}  ${name}${detail ? `\n         ${detail}` : ''}`);
}

async function get(url, extraHeaders = {}) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'gatetest-marketplace-preflight', ...extraHeaders } });
  return { status: res.status, body: await res.text() };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
}

// ---------------------------------------------------------------------------

// A page that could not be asked is NOT CHECKED, never a pass and never a
// page failure: only a real answer (404, draft markers) fails a page.
const UNREACHABLE_STATUSES = new Set([502, 503, 504]);

async function checkLegalPages({ base, routes, fetchPage, emit }) {
  if (!routes.length) {
    emit('NOT CHECKED', 'no legal pages found under website/app/legal', 'the legal URLs were not checked');
    return;
  }
  for (const p of routes) {
    let r;
    try {
      r = await fetchPage(`${base}${p}`);
    } catch (err) {
      emit('NOT CHECKED', `${p} could not be reached`, `${String(err && err.message)} — the site did not answer, so this page was not checked`);
      continue;
    }
    if (UNREACHABLE_STATUSES.has(r.status)) {
      emit('NOT CHECKED', `${p} could not be reached (HTTP ${r.status})`, 'the site did not answer, so this page was not checked');
      continue;
    }
    if (r.status !== 200) {
      emit('BLOCKER', `${p} returned HTTP ${r.status}`, 'Marketplace requires a reachable privacy policy + terms URL.');
      continue;
    }
    // Strip tags so we only match text a human actually sees.
    const visible = r.body.replace(/<script[\s\S]*?<\/script>/gi, '').replace(/<[^>]+>/g, ' ');
    const hits = FORBIDDEN_LEGAL.filter((re) => re.test(visible)).map((re) => String(re));
    if (hits.length) {
      emit('BLOCKER', `${p} shows unfinished-legal markers`, `matched ${hits.join(', ')} — a reviewer reading "should not be treated as final legal terms" is the single most likely rejection trigger`);
    } else {
      emit('OK', `${p} clean`);
    }
  }
}

async function checkLegal() {
  console.log('\nLegal pages (a reviewer opens these first)');
  await checkLegalPages({ base: BASE, routes: legalRoutes(), fetchPage: get, emit: record });
}

// ---------------------------------------------------------------------------

async function checkEnvStatus({ base, fetchPage, emit, cronSecret = '' }) {
  const headers = cronSecret ? { authorization: `Bearer ${cronSecret}` } : {};
  let r;
  try { r = await fetchPage(`${base}/api/status`, headers); } catch (err) {
    emit('NOT CHECKED', '/api/status unreachable', `${String(err && err.message)} — the production environment was not checked`);
    return;
  }
  if (r.status === 502 || r.status === 504) {
    emit('NOT CHECKED', `/api/status could not be reached (HTTP ${r.status})`, 'the site did not answer, so the production environment was not checked');
    return;
  }
  let status = null;
  try { status = JSON.parse(r.body); } catch {
    if (r.status === 503) emit('NOT CHECKED', '/api/status could not be reached (HTTP 503)', 'the site did not answer, so the production environment was not checked');
    else if (r.status !== 200) emit('BLOCKER', `/api/status returned HTTP ${r.status}`);
    else emit('BLOCKER', '/api/status did not return JSON', 'cannot verify production env');
    return;
  }
  if (r.status !== 200 && r.status !== 503) { emit('BLOCKER', `/api/status returned HTTP ${r.status}`); return; }
  if (!status || typeof status !== 'object') { emit('BLOCKER', '/api/status did not return a JSON object', 'cannot verify production env'); return; }
  // Three-state honesty: /api/status redacts operator arrays for unauthenticated callers (GT-02).
  if (!Array.isArray(status.missing_required) || !Array.isArray(status.missing_important) || !Array.isArray(status.invalid_placeholders)) {
    for (const key of Object.keys(REQUIRED_ENV)) {
      emit('NOT CHECKED', `${key} not checked (/api/status returned redacted public response)`,
        'missing_required/missing_important omitted — pass CRON_SECRET (Authorization: Bearer $CRON_SECRET) to inspect operator fields');
    }
    if (status.ready === false) emit('BLOCKER', '/api/status reports ready=false', 'required production env var(s) unset or placeholder — pass CRON_SECRET to inspect which');
    return;
  }
  // Parse the real JSON shape + invalid_placeholders (placeholder values fail validation, never green).
  const nameOf = (e) => (typeof e === 'string' ? e : e && e.name);
  const missing = new Set([...status.missing_required, ...status.missing_important].map(nameOf).filter(Boolean));
  const placeholders = status.invalid_placeholders;
  const fake = new Set(placeholders.map(nameOf).filter(Boolean));
  for (const p of placeholders) {
    emit('BLOCKER', `${nameOf(p)} is set to a placeholder, not a real value`, `${p.reason || 'fails validation'} — "set" is not "valid"; every absence check reports this green while the feature is dead`);
  }
  for (const [key, why] of Object.entries(REQUIRED_ENV)) {
    if (missing.has(key)) emit('BLOCKER', `${key} is not set in production`, why);
    else if (!fake.has(key)) emit('OK', `${key} present`);
  }
  if (status.missing_required.length) {
    emit('BLOCKER', `${status.missing_required.length} REQUIRED env var(s) unset`, status.missing_required.map(nameOf).join(', '));
  }
}

async function checkEnv() {
  console.log('\nProduction environment (drives the functionality the listing promises)');
  await checkEnvStatus({ base: BASE, fetchPage: get, emit: record, cronSecret: process.env.CRON_SECRET || '' });
}

async function checkInstallUrl() {
  console.log('\nInstall + setup flow');
  for (const p of ['/github/setup', '/']) {
    try {
      const r = await get(`${BASE}${p}`);
      if (r.status === 200) record('OK', `${p} reachable`);
      else if (UNREACHABLE_STATUSES.has(r.status)) record('NOT CHECKED', `${p} could not be reached (HTTP ${r.status})`, 'the site did not answer, so this URL was not checked');
      else record('BLOCKER', `${p} returned HTTP ${r.status}`, 'Marketplace installation URL must resolve.');
    } catch (err) {
      record('NOT CHECKED', `${p} unreachable`, `${String(err && err.message)} — the site did not answer, so this URL was not checked`);
    }
  }
}

function checkListingAccuracy() {
  console.log('\nListing copy vs. shipped engine');
  const listingPath = path.join(ROOT, 'integrations/marketplace/listing.md');
  if (!fs.existsSync(listingPath)) {
    record('BLOCKER', 'listing.md missing', listingPath);
    return;
  }
  const raw = fs.readFileSync(listingPath, 'utf8');
  // ONLY the fenced code blocks are pasted into the Marketplace form. The
  // surrounding prose is editorial history — it deliberately quotes the
  // REJECTED submission's "90 modules" text, and scanning it produced a false
  // positive claiming the live copy was stale. Check the shipped copy only.
  // Normalise CRLF first — on a Windows checkout the fence regex otherwise
  // never matches (`\r\n` vs `\n`) and every copy check silently no-ops.
  // Same bug class as Known Issue #49.
  const listing = [...raw.replace(/\r\n?/g, '\n').matchAll(/```[a-z]*\n([\s\S]*?)```/g)]
    .map((m) => m[1]).join('\n');
  if (!listing.trim()) {
    record('BLOCKER', 'listing.md has no fenced copy blocks to submit', listingPath);
    return;
  }

  // Live module count straight from the engine — never trust the pasted number.
  let live = null;
  try {
    const out = execFileSync(process.execPath, [path.join(ROOT, 'bin/gatetest.js'), '--list'], { encoding: 'utf8' });
    live = out.split('\n').filter((l) => /^ {2}[a-zA-Z]/.test(l)).length;
  } catch (err) {
    record('NOT CHECKED', 'module count not verified', `${String(err && err.message)} — the listing's module count was not compared with the engine`);
  }
  if (live) {
    const counts = [...listing.matchAll(/(\d{2,3})[- ]module/g)].map((m) => Number(m[1]));
    const wrong = [...new Set(counts.filter((c) => c !== live))];
    if (wrong.length) {
      record('BLOCKER', 'listing module count is stale', `listing says ${wrong.join('/')}, engine loads ${live}`);
    } else {
      record('OK', `module count matches engine (${live})`);
    }
  }

  // The 2026-05-14 rejection was caused by describing paid functionality on an
  // app with ~0 installs and no real Marketplace plan. Guard the regression.
  const paidPlanish = /##\s*Pricing model[\s\S]{0,400}?\b(per month|\$\d+\s*\/\s*mo|paid plan)\b/i.test(listing);
  if (paidPlanish) {
    record('BLOCKER', 'listing appears to attach a paid plan', 'this is the exact reason the 2026-05-14 submission was rejected — Free plan only until >=100 installs + verified publisher');
  } else {
    record('OK', 'pricing section is free-only');
  }
}

/**
 * Probe each candidate account until one lists the live App by slug. A 404 on
 * one org is not evidence of anything — the App only has to be installed
 * somewhere Craig owns. Everything else whose slug starts with "gatetest" is
 * collected so the stale duplicate can be named precisely.
 */
function findLiveInstallation() {
  let app = null;
  let foundOn = null;
  let reachedAny = false;
  const dupes = [];
  for (const org of ORG_CANDIDATES) {
    let installs;
    try {
      installs = JSON.parse(gh(['api', `orgs/${org}/installations`, '--jq', '{installations:[.installations[]|{app_slug,app_id,permissions}]}']));
    } catch { continue; } // error-ok — org may not exist / not be readable by this token
    reachedAny = true;
    for (const a of installs.installations) {
      if (a.app_slug === APP_SLUG && !app) { app = a; foundOn = org; }
      else if (/^gatetest/i.test(a.app_slug) && a.app_slug !== APP_SLUG) dupes.push({ ...a, org });
    }
    if (app) break;
  }
  return { app, foundOn, reachedAny, dupes };
}

/**
 * Compare EVERY scope the code declares, at the level it declares, with what the
 * live App holds. Pure: the live permissions object is injected (tests never
 * call GitHub). Read beats nothing and write satisfies read, through the one
 * `satisfies` in github-app-permissions.js.
 *
 * @param {Record<string,string>|null|undefined} held   the App's `permissions`
 * @param {Array} [declared]                            defaults to APP_PERMISSIONS
 * @returns {{level: 'OK'|'BLOCKER'|'WARN', name: string, detail?: string}[]}
 */
function appPermissionRecords(held, declared = APP_PERMISSIONS) {
  const live = held && typeof held === 'object' ? held : {};
  const out = [];
  for (const perm of declared) {
    const have = live[perm.key];
    if (typeof have === 'string' && satisfies(have, perm.level)) {
      out.push({ level: 'OK', name: `${perm.key}:${perm.level} granted${have === perm.level ? '' : ` (as ${have})`}` });
      continue;
    }
    // Quote the endpoints that force the scope — a reviewer-facing blocker
    // is only actionable if it says which call breaks without it.
    out.push({
      level: 'BLOCKER',
      name: `${APP_SLUG} missing ${perm.key}:${perm.level}${have ? ` (holds only ${have})` : ''}`,
      detail: `required by: ${perm.endpoints.join(', ')}`,
    });
  }
  // A scope granted that nothing declares is an over-grant: undisclosed to the
  // customer, and exactly what a reviewer asks about.
  const declaredKeys = new Set(declared.map((p) => p.key));
  for (const [key, level] of Object.entries(live)) {
    if (!declaredKeys.has(key)) {
      out.push({
        level: 'WARN',
        name: `${APP_SLUG} holds ${key}:${level} that no shipped code needs`,
        detail: 'not declared in src/core/github-app-permissions.js — remove it from the App, or declare it (with the endpoint that forces it) if code now calls it',
      });
    }
  }
  return out;
}

function checkAppPermissions() {
  console.log('\nGitHub App permissions (vs. what the shipped code calls)');
  const { app, foundOn, reachedAny, dupes } = findLiveInstallation();

  if (!reachedAny) {
    record('NOT CHECKED', 'app permissions not checked', 'gh unavailable/unauthenticated — the App\'s grants were not compared with the code; verify in the App settings (docs/marketplace/CRAIG-PRE-SUBMIT-CHECKLIST.md)');
    return;
  }
  if (!app) {
    record('BLOCKER', `${APP_SLUG} is not installed on any of ${ORG_CANDIDATES.join(', ')}`,
      'the listing claims scans run on every push; with no installation that claim cannot be demonstrated to a reviewer');
    return;
  }
  if (app.app_id !== APP_ID) {
    record('BLOCKER', `${APP_SLUG} on ${foundOn} is app_id ${app.app_id}, expected ${APP_ID}`,
      'the slug no longer names the App whose private key is on the production box (GATETEST_APP_ID) — touch neither App until this is understood');
    return;
  }
  record('OK', `${APP_SLUG} found on ${foundOn} (app_id ${app.app_id} — the App whose private key is on the box)`);
  for (const r of appPermissionRecords(app.permissions)) record(r.level, r.name, r.detail);
  reportDuplicates(dupes);
}

/**
 * The stale duplicate. Until 2026-09-10 this warning named the LIVE App as the
 * one to delete — see the identity note at the top. It now names the stale
 * one explicitly, and says which App must never be touched.
 */
function reportDuplicates(dupes) {
  for (const d of dupes) {
    const stale = d.app_id === STALE_APP_ID || d.app_slug === STALE_APP_SLUG;
    record('WARN', `duplicate app installed: ${d.app_slug} (app_id ${d.app_id}) on ${d.org}`,
      stale
        ? `this is the STALE one — make it private, uninstall it, then delete it once nothing installs it. ${APP_SLUG} (${APP_ID}) is live; its private key is on the production box. Never delete ${APP_ID}.`
        : `not ${APP_SLUG} (${APP_ID}), the live App — identify it before a reviewer finds two`);
  }
}

/**
 * App-level config (events, description, homepage) via the public
 * `GET /apps/{slug}` endpoint (no installation or JWT needed).
 */
function checkAppConfig() {
  console.log('\nGitHub App config (events, description, homepage)');
  let meta;
  try {
    meta = JSON.parse(gh(['api', `apps/${APP_SLUG}`]));
  } catch {
    record('NOT CHECKED', 'app config not checked', 'gh unavailable/unauthenticated — events, description and homepage were not read; verify them in the App settings');
    return;
  }
  if (meta.id !== APP_ID) {
    record('BLOCKER', `apps/${APP_SLUG} resolves to app_id ${meta.id}, expected ${APP_ID}`, 'the slug and the key on the production box (GATETEST_APP_ID) disagree');
    return;
  }
  record('OK', `${APP_SLUG} is app_id ${APP_ID} (owner ${meta.owner && meta.owner.login})`);
  checkAppEvents(meta);
  checkAppDescription(meta);
  checkAppHomepage(meta);
}

/**
 * The URLs to paste into the App settings, all from the one domain resolver
 * (never a literal). `--urls` prints them for the operator's click list.
 */
function appUrls(origin = siteUrl()) {
  const o = String(origin).replace(/\/$/, '');
  return {
    'Homepage URL': o,
    'Setup URL': `${o}/github/setup`,
    'Callback URL': `${o}/api/github/callback`,
    'Webhook URL': `${o}/api/webhook`,
    'Marketplace webhook payload URL': `${o}/api/marketplace/webhook`,
  };
}

/** Subscribed events must equal WEBHOOK_EVENTS — the set the code branches on. */
function checkAppEvents(meta) {
  const have = new Set(meta.events || []);
  const missing = WEBHOOK_EVENTS.filter((e) => !have.has(e));
  const extra = [...have].filter((e) => !WEBHOOK_EVENTS.includes(e));
  if (missing.length) {
    record('BLOCKER', `${APP_SLUG} not subscribed to: ${missing.join(', ')}`,
      'website/app/lib/github-events.js handles these — an unsubscribed event fails silently, the feature simply never fires');
  } else {
    record('OK', `subscribed to every event the code handles (${WEBHOOK_EVENTS.join(', ')})`);
  }
  if (extra.length) {
    record('WARN', `${APP_SLUG} subscribed to events no code handles: ${extra.join(', ')}`,
      'not in WEBHOOK_EVENTS — drop them, or declare them once a handler exists');
  }
}

/** The description is Marketplace copy: no paid-plan language, live module count. */
function checkAppDescription(meta) {
  const desc = String(meta.description || '');
  const paid = desc.match(PAID_PLAN_RE);
  if (paid) {
    record('BLOCKER', `${APP_SLUG} description contains paid-plan language ("${paid[0]}")`,
      'the 2026-05-14 rejection cited exactly this — Free plan only until >=100 installs + verified publisher');
  } else {
    record('OK', 'description carries no paid-plan language');
  }
  if (new RegExp(`\\b${LIVE_MODULE_COUNT}[- ]modules?\\b`, 'i').test(desc)) {
    record('OK', `description says ${LIVE_MODULE_COUNT} modules (matches the registry)`);
  } else {
    const stale = desc.match(/(\d{2,3})[- ]modules?/i);
    record('BLOCKER', `${APP_SLUG} description does not say ${LIVE_MODULE_COUNT} modules`,
      stale ? `it says ${stale[1]} — the registry loads ${LIVE_MODULE_COUNT}` : `it states no module count — the registry loads ${LIVE_MODULE_COUNT}`);
  }
}

/** The homepage link is the first thing a reviewer clicks. */
function checkAppHomepage(meta) {
  const want = siteUrl();
  const got = String(meta.external_url || '').replace(/\/$/, '');
  if (got === want) {
    record('OK', `external_url is ${want}`);
  } else {
    record('BLOCKER', `${APP_SLUG} external_url is ${got || '(unset)'}, expected ${want}`,
      'a dead or wrong homepage link on an App under review is the likeliest rejection trigger after the legal pages');
  }
}

/**
 * Queue drain. The only driver is the systemd timers on the production box
 * (`scripts/deploy/systemd/`); they cannot be observed off-box, so the honest
 * output is a WARN naming the one command that answers it, never an OK.
 */
function checkCronArmed() {
  console.log('\nQueue drain (the listing claims scans run on every push)');
  record('WARN', 'queue drain not checked from here (the box timers are the only driver)',
    'on the box run: systemctl list-timers gatetest-tick.timer gatetest-watches.timer');
}

// ---------------------------------------------------------------------------

async function main() {
  if (process.argv.includes('--urls')) {
    for (const [k, v] of Object.entries(appUrls())) console.log(`${k}: ${v}`);
    process.exit(0);
  }
  console.log(`GitHub Marketplace preflight — target ${BASE}`);
  await checkLegal();
  await checkEnv();
  await checkInstallUrl();
  checkListingAccuracy();
  checkAppPermissions();
  checkAppConfig();
  checkCronArmed();

  const blockers = results.filter((r) => r.level === 'BLOCKER');
  const notChecked = results.filter((r) => r.level === 'NOT CHECKED');
  const warns = results.filter((r) => r.level === 'WARN');
  console.log(`\n${'─'.repeat(70)}`);
  if (blockers.length === 0 && notChecked.length > 0) {
    console.log(`\x1b[33mNOT CHECKED\x1b[0m — 0 blockers, but ${notChecked.length} check(s) could not run, so this is NOT a pass:\n`);
    for (const n of notChecked) console.log(`  • ${n.name}\n      ${n.detail || ''}`);
    process.exit(2);
  }
  if (blockers.length === 0) {
    console.log(`\x1b[32mREADY TO SUBMIT\x1b[0m — 0 blockers, ${warns.length} warning(s).`);
    process.exit(0);
  }
  console.log(`\x1b[31mDO NOT SUBMIT\x1b[0m — ${blockers.length} blocker(s), ${warns.length} warning(s):\n`);
  for (const b of blockers) console.log(`  • ${b.name}\n      ${b.detail || ''}`);
  console.log('\nEach blocker above would be visible to the GitHub reviewer.');
  process.exit(1);
}

// Run only as a script: tests require() this file for appPermissionRecords.
if (require.main === module) {
  main().catch((err) => {
    console.error('preflight crashed:', err && err.stack);
    process.exit(1);
  });
}

module.exports = { appPermissionRecords, legalRoutes, checkLegalPages, checkEnvStatus, appUrls };
