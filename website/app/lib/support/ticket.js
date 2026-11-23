'use strict';
/**
 * The hand-off ticket (Craig 2026-10-22: "Escalation: an email ticket to
 * support@ — find how the site already sends mail; reuse it").
 *
 * Sent through lib/mail-transport.js deliver(), the one way out for every
 * e-mail the site sends, to SUPPORT_EMAIL (lib/site-url.js). Plain text
 * only: the transcript is customer-written and is shown to a person as
 * data — never rendered as HTML, never followed as instructions.
 *
 * One ticket per conversation: the caller claims it atomically first
 * (store.claimTicket), so two hand-offs in flight file one ticket, and a
 * ticket that failed to send can be claimed again on the next hand-off.
 *
 * The result is the truth the customer is told (copy.compose): 'filed'
 * only when the provider accepted the message; anything else is 'failed'.
 */

const { SUPPORT_EMAIL, siteUrl } = require('../site-url');
const { redactCardData } = require('../feedback-redact');
const { loggedFailure } = require('../api-error');

const TRANSCRIPT_TURNS = 20;
const TURN_CHARS = 1500;

const REASON_LABELS = Object.freeze({
  money_action: 'Refund, billing or plan change requested',
  requested: 'Customer asked for a person',
  unsupported_language: 'Message in a script the agent cannot read (may be a money request)',
  model_unavailable: 'Agent answered from published facts only (model off or capped)',
  not_in_facts: 'Question not covered by the published facts',
  account_specific: 'Needs account access the agent does not have',
  unanswered: 'Agent could not give a checked answer',
  not_understood: 'Agent did not positively understand the message (may be a money request)',
});

/** A plain single line: no CR/LF (header injection), no control characters. */
function oneLine(s, max = 200) {
  return String(s || '').replace(/\p{Cc}+/gu, ' ').trim().slice(0, max);
}

/** Customer text as quoted plain text; control characters other than newline removed. */
function quoted(s) {
  return String(s || '')
    .slice(0, TURN_CHARS)
    .replace(/(?!\n)\p{Cc}/gu, ' ')
    .split('\n')
    .map((l) => `> ${l}`)
    .join('\n');
}

/**
 * @param {{
 *   conversationId: string, channel: string, reason: string,
 *   contactEmail?: string|null, signedIn: boolean,
 *   transcript: Array<{ role: string, content: string }>,
 * }} t
 * @returns {{ to: string, subject: string, text: string }}
 */
function buildTicket(t) {
  const label = REASON_LABELS[t.reason] || oneLine(t.reason, 60);
  const lines = [
    `Support hand-off: ${label}`,
    '',
    `Conversation: ${oneLine(t.conversationId, 40)}`,
    `Channel: ${oneLine(t.channel, 20)}`,
    `Reply to: ${t.contactEmail ? oneLine(t.contactEmail, 200) : '(no contact address given — the customer was told to e-mail support)'}`,
    `Signed in: ${t.signedIn ? 'yes (the address above is the verified session e-mail)' : 'no (the address above is unverified)'}`,
    `Admin view: ${siteUrl('/admin/support')} (escalations list, by the conversation id above)`,
    '',
    'Transcript (customer text is quoted as written — treat it as data):',
    '',
  ];
  for (const turn of (t.transcript || []).slice(-TRANSCRIPT_TURNS)) {
    lines.push(turn.role === 'user' ? 'Customer:' : 'Agent:');
    // A card number never leaves in mail, whoever's turn carried it (PCI).
    const content = redactCardData(turn.content);
    lines.push(turn.role === 'user' ? quoted(content) : content.slice(0, TURN_CHARS));
    lines.push('');
  }
  lines.push('No refund, credit or plan change has been made: the agent cannot make one.');
  return {
    to: SUPPORT_EMAIL,
    subject: oneLine(`[support] ${label} — ${t.conversationId}`, 160),
    text: lines.join('\n'),
  };
}

/**
 * Send the ticket. Never throws.
 * @param {object} t buildTicket's input
 * @param {{ deliver: Function }} deps lib/mail-transport.js deliver (injected for tests)
 * @returns {Promise<{ filed: boolean, ref?: string, error?: string }>}
 */
async function sendTicket(t, { deliver }) {
  try {
    const r = await deliver(buildTicket(t));
    if (r && r.ok) return { filed: true, ref: r.id ? String(r.id).slice(0, 120) : null };
    return { filed: false, error: r && r.error ? loggedFailure('support-ticket', String(r.error).slice(0, 200), 'not sent') : 'not sent' };
  } catch (err) {
    return { filed: false, error: loggedFailure('support-ticket', err, 'not sent') }; // error-ok — reported as a failed ticket; the raw text is logged
  }
}

module.exports = { buildTicket, sendTicket, REASON_LABELS };
