'use strict';
/**
 * The support conversation's browser-side rules, as plain functions — the
 * hook (components/support/useSupportChat.ts) and the conversation component
 * use them, and tests/support-ui-review.test.js runs them under `node --test`.
 *
 * Three things live here because each one decides something:
 *
 *   1. MODE — what the server says it is (GET /api/chat `{ enabled }`, then
 *      each reply's `mode`). "stateless" is the privacy gate's off state
 *      (GATETEST_SUPPORT_AGENT_ENABLED unset): answers come from the published
 *      information only, nothing is stored, nothing is passed to a person.
 *      "unknown" (the check failed) is treated like "stateless" for what the
 *      page offers, and nothing is kept.
 *
 *   2. THE BROWSER COPY — the display copy of the turns under the key the
 *      cookie policy names (legal/_facts.js: gatetest-chat-history-v1). It is
 *      tagged with its OWNER: "anon", or "u:" + a SHA-256 of the signed-in
 *      e-mail (never the address itself). WHERE it lives follows the owner
 *      (storageAreaFor): a signed-in customer's turns — the ones that can
 *      carry their own account's answers — in sessionStorage, so they last
 *      for this tab only; a signed-out visitor's in localStorage. It is
 *      restored only for the same owner, only in agent mode; any other copy
 *      — another customer, signed out since (any path, an expired session
 *      included), no owner tag at all (the pre-review widget wrote none),
 *      unreadable — is removed at load in every mode (shouldRemoveCopy, the
 *      one rule, per area), never shown. An account copy an older build
 *      left in localStorage is moved to sessionStorage when it is this
 *      customer's and removed either way (planLoad). Sign-out clears both
 *      areas, tells every mounted conversation (CLEARED_EVENT) and, through
 *      a localStorage event, every other tab. So does an expired session:
 *      whenever a tab reads /api/auth/me (load, coming back into view, a
 *      clear) it tells the other tabs who it found (OWNER_CHANNEL), and a
 *      tab holding an account copy whose owner has signed out or changed
 *      runs the same clear (ownerChanged → clearSupportCopy).
 *
 *   3. LABELS — the text that says what happened to each reply. "Checked"
 *      only for an answer the server checked (state "answered", which the
 *      citation check gives only when every sentence is cited) AND that
 *      arrived with its sources. And what a screen reader hears when a reply
 *      arrives (announcement): its fixed lead and how many sources it has,
 *      never the whole reply.
 *
 *   4. WHAT THE /support HEADER CLAIMS (pageScope) — by the same mode, so
 *      it never says the assistant reads your account while it cannot.
 */

const STORAGE_KEY = 'gatetest-chat-history-v1';
const COPY_VERSION = 2;
const CLEARED_EVENT = 'gatetest:support-copy-cleared';
const OWNER_SALT = 'gatetest-support-owner:';
/**
 * The BroadcastChannel a tab announces each /api/auth/me result on. It
 * carries only the owner tag ("anon" or "u:<hash>", never an address) and
 * stores nothing.
 */
const OWNER_CHANNEL = 'gatetest-support-owner';

/**
 * What the contact form and the "ask a person" button send. Pinned by the
 * test to triage (lib/support/intent.js) as a request for a person — the
 * one way a visitor's own action files a ticket.
 */
const PERSON_REQUEST_MESSAGE = 'I would like to talk to a person — please reply to me by e-mail.';

const LABELS = Object.freeze({
  checked: "Checked against GateTest's published information",
  unchecked: 'Not checked against the published information',
});

const INTRO = Object.freeze({
  agent: "I'm GateTest's AI support assistant. I answer from GateTest's published prices, policies and product information, and pass anything else to a person.",
  panelAgent: "I'm GateTest's AI support assistant. I answer from GateTest's published prices, policies and your own account, and pass anything else to a person.",
  stateless: "I'm GateTest's AI support assistant. Right now I answer from GateTest's published information only, and nothing you type here is kept. To reach a person, e-mail the address below.",
  panelStateless: "I'm GateTest's AI support assistant. Account answers are switched off on this site for now: I answer from GateTest's published information only, and nothing you type here is kept. To reach a person, e-mail the address below.",
});

/**
 * What the /support header says the assistant does — one definition per
 * mode, rendered by components/support/SupportScope.tsx from the mode the
 * chat reports. Each line is true in its mode; "unknown" (the check has not
 * answered, or failed) says only what is true in both.
 */
const PAGE_SCOPE = Object.freeze({
  agent: "Ask the AI support assistant below. It answers from GateTest's published prices, policies and product information, and when you are signed in, from your own account. It hands anything else, and anything involving money, to a person.",
  stateless: "Ask the AI support assistant below. Right now it answers from GateTest's published prices, policies and product information only — not from your account — and nothing you type is kept. It can't make refunds or any other change involving money: for that, or anything it can't answer, e-mail a person at the address below.",
  unknown: "Ask the AI support assistant below. It answers from GateTest's published prices, policies and product information. It can't make refunds or any other change involving money — a person does that.",
});

/** The header line for a mode; anything unreadable gets the line true in both. */
function pageScope(mode) {
  if (mode === 'agent') return PAGE_SCOPE.agent;
  if (mode === 'stateless') return PAGE_SCOPE.stateless;
  return PAGE_SCOPE.unknown;
}

/** @returns {'agent'|'stateless'|'unknown'} */
function modeOf(body) {
  if (body && body.enabled === true) return 'agent';
  if (body && body.enabled === false) return 'stateless';
  return 'unknown';
}

/**
 * The owner of this browser's copy, from GET /api/auth/me?optional=1.
 * @param {unknown} me the parsed body, or null when the request failed
 * @param {((s: string) => Promise<string>) | null} digest hex SHA-256
 * @returns {Promise<string|null>} "anon", "u:<32 hex>", or null (cannot tell)
 */
async function ownerFromMe(me, digest) {
  if (!me || typeof me !== 'object') return null;
  if (me.authenticated === false) return 'anon';
  const email = typeof me.email === 'string' ? me.email.trim().toLowerCase() : '';
  if (!email.includes('@') || typeof digest !== 'function') return null;
  const hex = await digest(OWNER_SALT + email);
  return typeof hex === 'string' && /^[0-9a-f]{32,}$/.test(hex) ? `u:${hex.slice(0, 32)}` : null;
}

/** The browser's SHA-256, or null where it is unavailable (an insecure context). */
function browserDigest(win) {
  const subtle = win && win.crypto && win.crypto.subtle;
  if (!subtle || typeof win.TextEncoder !== 'function') return null;
  return async (s) => {
    const buf = await subtle.digest('SHA-256', new win.TextEncoder().encode(s));
    return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  };
}

function isTurn(t) {
  return Boolean(t) && typeof t === 'object' && (t.role === 'user' || t.role === 'assistant') && typeof t.content === 'string';
}

/**
 * @returns {{ conversationId: string|null, turns: object[], rated: 'up'|'down'|null } | null}
 *   null: nothing to restore (and the caller removes what is stored)
 */
function restoreCopy(raw, { owner, mode }) {
  if (!owner || mode !== 'agent' || typeof raw !== 'string' || !raw) return null;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return null; }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  if (parsed.v !== COPY_VERSION || parsed.owner !== owner) return null;
  return {
    conversationId: typeof parsed.conversationId === 'string' ? parsed.conversationId : null,
    turns: Array.isArray(parsed.turns) ? parsed.turns.filter(isTurn) : [],
    rated: parsed.rated === 'up' || parsed.rated === 'down' ? parsed.rated : null,
  };
}

/** A signed-in customer's owner tag ("u:" + hash) — their copy can hold their own account's answers. */
function isAccountOwner(owner) {
  return typeof owner === 'string' && owner.startsWith('u:');
}

/**
 * Where a copy for this owner is kept: 'session' (sessionStorage, this tab
 * only) for a signed-in customer, 'local' (localStorage) for a signed-out
 * visitor, null when the owner is unknown (nothing is kept).
 */
function storageAreaFor(owner) {
  if (isAccountOwner(owner)) return 'session';
  if (owner === 'anon') return 'local';
  return null;
}

/**
 * Has the account a tab held signed out, or become someone else? Only an
 * account owner can "change": an anonymous copy is left to the load rules,
 * and with the owner unknown (a failed read) nothing is decided.
 * @param {string|null|undefined} previous the owner this tab held, or its copy's tag
 * @param {string|null} seen the owner an /api/auth/me read just found, here or in another tab
 */
function ownerChanged(previous, seen) {
  return isAccountOwner(previous) && (seen === 'anon' || isAccountOwner(seen)) && seen !== previous;
}

/** The owner tag of a stored copy, or null. */
function copyOwner(raw) {
  if (typeof raw !== 'string') return null;
  const tag = ownerTagOf(raw);
  return typeof tag === 'string' ? tag : null;
}

function ownerTagOf(raw) {
  try {
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed.owner : undefined;
  } catch {
    return undefined; // error-ok — an unreadable copy has no owner tag
  }
}

/**
 * Should the copy stored in `area` be removed now, unread? The one rule.
 *   - In localStorage, a signed-in customer's copy, always — whoever is
 *     here and whatever the mode, the owner unknown included: account turns
 *     are kept for one tab only (planLoad moves this customer's first).
 *   - In either area: when the agent is off, and — whatever the mode,
 *     "unknown" included — whenever the owner is known and the copy is not
 *     tagged with it: another account's, one left by an account that has
 *     signed out since (the dashboard button, an expired session, a
 *     sign-out in another tab), an untagged or unreadable one. With the
 *     owner unknown nothing else is removed (and restoreCopy shows nothing).
 * `area` defaults to 'session', whose rules are the owner-tag rules alone.
 */
function shouldRemoveCopy(raw, { owner, mode, area = 'session' }) {
  if (typeof raw !== 'string') return false;
  if (area === 'local' && isAccountOwner(ownerTagOf(raw))) return true;
  if (mode === 'stateless') return true;
  if (!owner) return false;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return true; } // error-ok — an unreadable copy has no owner tag
  return !parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== COPY_VERSION || parsed.owner !== owner;
}

/**
 * What to do with both areas at load, for this owner and mode.
 * @param {{ localRaw: string|null, sessionRaw: string|null, owner: string|null, mode: string }} ctx
 * @returns {{ copy: ReturnType<typeof restoreCopy>, writeSession: string|null, removeLocal: boolean, removeSession: boolean }}
 *   copy: what to show; writeSession: a copy to move into sessionStorage
 *   (this customer's, found only in localStorage); removeLocal /
 *   removeSession: shouldRemoveCopy for each area.
 */
function planLoad({ localRaw, sessionRaw, owner, mode }) {
  const area = storageAreaFor(owner);
  const fromSession = area === 'session' ? restoreCopy(sessionRaw, { owner, mode }) : null;
  const fromLocal = restoreCopy(localRaw, { owner, mode });
  let copy = null;
  let writeSession = null;
  if (area === 'session') {
    copy = fromSession || fromLocal;
    if (!fromSession && fromLocal) writeSession = serialiseCopy({ owner, ...fromLocal });
  } else if (area === 'local') {
    copy = fromLocal;
  }
  return {
    copy,
    writeSession,
    removeLocal: shouldRemoveCopy(localRaw, { owner, mode, area: 'local' }),
    removeSession: shouldRemoveCopy(sessionRaw, { owner, mode, area: 'session' }),
  };
}

function serialiseCopy({ owner, conversationId, turns, rated }) {
  return JSON.stringify({ v: COPY_VERSION, owner, conversationId, turns, rated });
}

/**
 * Remove the copy from both areas and tell every mounted conversation;
 * never throws. sessionStorage belongs to one tab, so other tabs are told
 * through localStorage: the key is written and removed, and each tab's
 * "storage" listener sees it removed (a removal of nothing fires no event).
 */
function clearSupportCopy(win, makeEvent) {
  try { win.sessionStorage.removeItem(STORAGE_KEY); } catch { /* error-ok — blocked storage: nothing was kept to clear */ }
  try { win.localStorage.setItem(STORAGE_KEY, '{}'); } catch { /* error-ok — blocked storage: other tabs reset at their next load */ }
  try { win.localStorage.removeItem(STORAGE_KEY); } catch { /* error-ok — blocked storage: nothing was kept to clear */ }
  try { win.dispatchEvent(makeEvent(CLEARED_EVENT)); } catch { /* error-ok — no listener to tell */ }
}

/** The most a reply's announcement quotes of its lead. */
const ANNOUNCE_MAX_CHARS = 240;

/**
 * What a screen reader hears when a reply arrives — the transcript itself
 * is not a live region, so a 6,000-character reply is not read out whole.
 * The reply's first line (always the fixed lead the server chose) and how
 * many sources it has; a failure's own short message.
 */
function announcement(t) {
  if (!t || t.role !== 'assistant') return null;
  const first = String(t.content || '').split('\n').map((l) => l.trim()).find(Boolean) || '';
  const lead = first.length > ANNOUNCE_MAX_CHARS ? `${first.slice(0, ANNOUNCE_MAX_CHARS - 1)}…` : first;
  if (t.failed) return lead;
  const n = Array.isArray(t.citations) ? t.citations.length : 0;
  return `${lead} (${n === 0 ? 'no' : n} source${n === 1 ? '' : 's'})`;
}

/** The label for a reply — the one definition the component renders. */
function stateLabel(t) {
  if (!t || t.role !== 'assistant') return null;
  if (t.failed) return 'Not answered';
  switch (t.state) {
    case 'answered':
      return Array.isArray(t.citations) && t.citations.length > 0 ? LABELS.checked : LABELS.unchecked;
    case 'facts_only':
      if (t.modelState === 'off') return 'From the published information only — detailed answers are switched off';
      if (t.modelState === 'capped') return 'From the published information only — a usage limit was reached';
      if (t.modelState === 'unavailable') return 'From the published information only — detailed answers are unavailable';
      return 'From the published information only';
    case 'handoff':
      if (t.ticket === 'filed') return 'Passed to a person — they will reply by e-mail';
      if (t.ticket === 'failed') return 'Could not be passed to a person automatically';
      return 'Needs a person';
    case 'refused': return 'Outside what I can help with';
    default: return null;
  }
}

module.exports = {
  STORAGE_KEY, COPY_VERSION, CLEARED_EVENT, OWNER_CHANNEL, PERSON_REQUEST_MESSAGE, LABELS, INTRO, PAGE_SCOPE, ANNOUNCE_MAX_CHARS,
  modeOf, pageScope, ownerFromMe, browserDigest, restoreCopy, shouldRemoveCopy, storageAreaFor, planLoad, serialiseCopy,
  clearSupportCopy, ownerChanged, copyOwner, stateLabel, announcement, isTurn,
};
