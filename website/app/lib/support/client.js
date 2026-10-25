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
 *      e-mail (never the address itself). It is restored only for the same
 *      owner, only in agent mode; any other copy — another customer, signed
 *      out since (any path, an expired session included), no owner tag at
 *      all (the pre-review widget wrote none), unreadable — is removed at
 *      load in every mode (shouldRemoveCopy), never shown. Sign-out clears
 *      it and tells every mounted conversation (CLEARED_EVENT).
 *
 *   3. LABELS — the text that says what happened to each reply. "Checked"
 *      only for an answer the server checked (state "answered", which the
 *      citation check gives only when every sentence is cited) AND that
 *      arrived with its sources.
 */

const STORAGE_KEY = 'gatetest-chat-history-v1';
const COPY_VERSION = 2;
const CLEARED_EVENT = 'gatetest:support-copy-cleared';
const OWNER_SALT = 'gatetest-support-owner:';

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

/**
 * Should the stored copy be removed now, unread? Yes when the agent is off,
 * and — whatever the mode, "unknown" included — whenever the owner is known
 * and the copy is not tagged with it: another account's, one left by an
 * account that has signed out since (the dashboard button, an expired
 * session, a sign-out in another tab), an untagged or unreadable one. With
 * the owner unknown nothing is removed (and restoreCopy shows nothing).
 */
function shouldRemoveCopy(raw, { owner, mode }) {
  if (typeof raw !== 'string') return false;
  if (mode === 'stateless') return true;
  if (!owner) return false;
  let parsed;
  try { parsed = JSON.parse(raw); } catch { return true; } // error-ok — an unreadable copy has no owner tag
  return !parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.v !== COPY_VERSION || parsed.owner !== owner;
}

function serialiseCopy({ owner, conversationId, turns, rated }) {
  return JSON.stringify({ v: COPY_VERSION, owner, conversationId, turns, rated });
}

/** Remove the copy and tell every mounted conversation; never throws. */
function clearSupportCopy(win, makeEvent) {
  try { win.localStorage.removeItem(STORAGE_KEY); } catch { /* error-ok — blocked storage: nothing was kept to clear */ }
  try { win.dispatchEvent(makeEvent(CLEARED_EVENT)); } catch { /* error-ok — no listener to tell */ }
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
  STORAGE_KEY, COPY_VERSION, CLEARED_EVENT, PERSON_REQUEST_MESSAGE, LABELS, INTRO,
  modeOf, ownerFromMe, browserDigest, restoreCopy, shouldRemoveCopy, serialiseCopy, clearSupportCopy, stateLabel, isTurn,
};
