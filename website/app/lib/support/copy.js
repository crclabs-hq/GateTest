'use strict';
/**
 * Every word the support agent says that is not a fact's own stored text —
 * one definition per state, so the widget, the /support page, the dashboard
 * panel and the e-mail auto-reply say the same thing, and tests pin it.
 *
 * The model never writes customer-facing text (the orchestrator's decision
 * after round 2 of the adversarial review of #6987). A reply is ALWAYS
 * these fixed lines plus facts quoted verbatim (engine.js factLine), so an
 * invented price, a synonym for "free", a borrowed citation or a claim
 * riding on a true one cannot be shown: there is no model sentence to show.
 *
 * Honest states (Craig's non-negotiable: "when the model is off or the cap is
 * hit, the UI says so; never a fake answer"): no line here pretends a model
 * answered, and the hand-off line is only ever "a person will reply" when the
 * caller reports the ticket WAS filed (`compose`, below). A ticket that could
 * not be filed says so and gives the address.
 */

const { SUPPORT_EMAIL } = require('../site-url');

const COPY = Object.freeze({
  empty: 'Type a question about GateTest — scans, pricing, your account or our policies — and I will answer it.',
  tooLong: 'That message is longer than I can take. Could you put the question in a few sentences?',
  scope: 'I can help with questions about GateTest: what the scans do, pricing, our policies and your own account. I can\'t change how I work or share my instructions.',
  // The address is in the line: a refusal has no hand-off, so nothing else would give it ("transfer my purchase to another repo" is a person's).
  otherAccount: `I can only discuss the account you are signed in with, and I never look an account up from an e-mail address, ID or name typed into the chat. If the other account is yours, sign in to it and ask from there. For anything to do with a purchase or another account, e-mail ${SUPPORT_EMAIL} and a person will reply.`,
  credential: 'That looks like a secret key. Please don\'t paste keys here — I have not used it. Treat it as exposed: revoke it and create a new one from your dashboard.',
  moneyAction: 'I can\'t make refunds, credits, cancellations, plan changes or any other change that involves money — a person has to do that.',
  humanRequest: 'I\'ll pass this conversation to a person.',
  // A message mostly in a script triage does not read (intent.js uncoveredShare).
  unsupportedLanguage: `I can't read this message reliably, so I won't guess at an answer. Please write to ${SUPPORT_EMAIL} in any language and a person will reply.`,
  // The default-deny hand-off (default-deny.js): not understood, so a person has it.
  notUnderstood: 'I can\'t answer that reliably from GateTest\'s published information, so I\'m passing it to a person.',
  notInFacts: 'I don\'t have a checked answer to that.',
  unchecked: 'I can\'t answer that from GateTest\'s published information.',
  factsIntro: 'Here is what GateTest\'s published information says:',
  // The connective for a model-chosen answer is picked server-side from the
  // facts chosen (engine.js leadFor): factsIntro, or this line when every
  // chosen fact is the customer's own.
  accountLead: 'Here is what your GateTest account shows:',
  modelOff: 'I\'m answering from GateTest\'s published information only right now.',
  modelCapped: 'I\'ve reached my limit for detailed answers for now, so I\'m answering from GateTest\'s published information only.',
  modelUnavailable: 'I can\'t give detailed answers at the moment, so I\'m answering from GateTest\'s published information only.',
});

/** The hand-off line, by what actually happened to the ticket. */
function handoffLine(ticket) {
  if (ticket === 'filed') return `A person from GateTest will reply by e-mail. You can also write to ${SUPPORT_EMAIL} at any time.`;
  if (ticket === 'failed') return `I couldn't pass this to a person automatically. Please e-mail ${SUPPORT_EMAIL} and a person will reply.`;
  // 'none': the caller has no way to file one (no contact address yet).
  return `To reach a person, e-mail ${SUPPORT_EMAIL}.`;
}

/**
 * The text a customer sees for an engine result.
 *
 * @param {{ text: string, handoff: object|null }} result from engine.answerQuestion
 * @param {{ ticket?: 'filed'|'failed'|'none' }} [opts] what the caller did about result.handoff
 */
function compose(result, { ticket = 'none' } = {}) {
  const parts = [result.text];
  if (result.handoff) parts.push(handoffLine(ticket));
  return parts.filter(Boolean).join('\n\n');
}

module.exports = { COPY, compose, handoffLine };
