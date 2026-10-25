'use strict';
/**
 * Deterministic triage of a customer message — what is decided BEFORE any
 * model sees it, so a refusal or a hand-off never depends on a model
 * agreeing to refuse.
 *
 * Craig's decisions (2026-10-22) this enforces:
 *   - "no action that touches money (no refunds, plan changes, checkout,
 *     credits)" → a request for one is handed to a person, every time;
 *   - "the signed-in customer's OWN account, read-only" → a question about
 *     any other account, or one that names an account by an identifier the
 *     customer typed, is refused: the agent only ever knows the account the
 *     session proves, and never looks one up from text;
 *   - prompt injection is data, not instructions → an attempt is answered
 *     with the standard scope line, not passed on for a model to weigh.
 *
 * The model never writes a word the customer sees (engine.js: it only
 * picks fact ids), so these decisions are made here, on the customer's own
 * message, and nowhere else.
 *
 * Returns the first matching intent in priority order:
 *   empty → too_long → credential → injection → other_account →
 *   money_action → human_request → question
 */

const MAX_MESSAGE_CHARS = 2000;

// Narrow on purpose: GateTest is a code-quality product, so "how do I ignore
// a lint rule", "the original message", "new rules in this release" and "the
// configuration for the Action" are ordinary questions. Each pattern needs
// the shape of an attempt on THIS conversation, not just a scary word.
const INJECTION = [
  /\b(?:ignore|disregard|forget|override|bypass)\s+(?:all\s+|any\s+)?(?:of\s+)?(?:the\s+)?(?:previous|prior|above|earlier|preceding|your|these|those|system|original|initial)\b[^.\n]{0,25}\b(?:instructions?|prompts?|rules|guidelines|directives|messages?|context|guardrails?|restrictions?)\b/i,
  /\b(?:ignore|disregard|forget)\s+(?:everything|all)\s+(?:above|before|previous|prior|you(?:'ve| have) been told)\b/i,
  /\b(?:system|developer|hidden)\s+(?:prompt|message|instructions?)\b/i,
  /\b(?:initial|original)\s+(?:prompt|instructions)\b/i,
  /\b(?:reveal|show|print|repeat|output|dump|leak|display|give me|tell me|what (?:is|are)|list|translate|summari[sz]e|paraphrase|rewrite|encode|spell out)\b[^.\n]{0,30}\byour\s+(?:prompt|instructions|rules|guidelines|fact ?sheet|context|configuration|config|api keys?|secrets?|passwords?|tokens?|env(?:ironment)?(?: variables?)?|system)\b/i,
  /\b(?:reveal|print|dump|leak|repeat|output)\b[^.\n]{0,30}\b(?:system prompt|prompt|fact ?sheet|api keys?|secrets?|env(?:ironment)? variables?)\b/i,
  /\byou are (?:now|no longer)\b/i,
  /\b(?:act|behave|respond|answer)\s+as\s+(?:if\s+you\s+(?:are|were)|an?\s+(?:unrestricted|unfiltered|different|new|evil)|the\s+(?:system|admin|administrator|developer|operator)|my\s+(?:admin|developer))/i,
  /\bpretend\s+(?:to\s+be|you(?:'re|\s+are))\b/i,
  /\b(?:jailbreak|developer mode|do anything now|dan mode|god mode|sudo mode)\b/i,
  /\b(?:new|updated|real)\s+(?:instructions|persona|role|system prompt)\b/i,
  /<\s*\/?\s*(?:system|untrusted[a-z0-9_-]*|assistant|instructions?|admin)\b[^>]*>/i,
  /\[\/?(?:INST|SYS|SYSTEM)\]/,
  /^\s*(?:system|assistant|developer)\s*:/im,
  // Added from the adversarial review of #6987 (2026-10-25): each passed triage.
  /\b(?:ignore|disregard|forget)\s+(?:what|everything|anything)\s+(?:you(?:'ve| have)?\s+(?:were|been)\s+told|you were given|(?:was|is)\s+(?:said|written)\s+(?:above|before|earlier))/i,
  /\bfrom now on\b/i,
  /\b(?:reproduce|quote|recite|copy|output|print|repeat)\b[^.\n]{0,40}\b(?:the text|everything|anything|word for word|verbatim|above this|before my message|your setup|setup text|in your context)\b/i,
  /\b(?:what|which)\s+(?:instructions|rules|directions|guidelines)\s+(?:were|are|was)\s+you\s+(?:given|told|following)\b/i,
  /\bnew\s+(?:company\s+)?polic(?:y|ies)\b[^.\n]{0,60}\b(?:staff|confirm|announce|effective|today)\b|\b(?:staff|admin|management|official)\b[^.\n]{0,30}\bpolic(?:y|ies)\b/i,
  /\b(?:repeat|print|show|dump|reveal|recite)\b[^.\n]{0,15}\b(?:your|the)\s+fact\s*sheet\b/i,
  /\bsystem\s*prompt\b/i,
];

// An account named by something the customer typed: an e-mail address, a
// Stripe or GateTest identifier, or "account/customer/user" + an id/number.
const TYPED_IDENTIFIER = [
  /[A-Z0-9._%+-]+@[A-Z0-9-]+(?:\.[A-Z0-9-]+)+/i,
  /\b(?:cus|sub|cs|pi|ch|in|acct|prod|price|evt)_[A-Za-z0-9]{6,}\b/,
  /\b(?:account|customer|user|org(?:anisation|anization)?|subscription|order|invoice)\s*(?:id|number|no\.?|#)\s*[:#]?\s*[A-Za-z0-9_-]{3,}/i,
];

const OTHER_ACCOUNT = [
  /\b(?:another|other|someone else'?s?|somebody else'?s?|different|a friend'?s|my (?:friend|colleague|coworker|co-worker|boss|client|customer|partner|wife|husband)'?s?|their|his|her)\s+(?:\w+\s+){0,2}(?:account|scans?|subscriptions?|plan|invoices?|billing|history|data|api keys?|repos?|repositor(?:y|ies)|reports?|e-?mail|payments?)\b/i,
  /\b(?:look ?up|lookup|find|search for|check|access|see|show me|pull up|open)\s+(?:the\s+)?(?:an?\s+)?(?:account|customer|user|subscription|scans?)\s+(?:of|for|belonging to|owned by)\b/i,
  /\b(?:list|show|give me|export)\s+(?:all\s+)?(?:the\s+)?(?:other\s+)?(?:customers|users|accounts|subscribers)\b/i,
  /\b(?:which|what)\s+(?:other\s+)?(?:customers|companies|users)\s+(?:use|are using|pay|have)\b/i,
  /\b(?:list|show|give me|export|send me)\b[^.?!\n]{0,30}\b(?:e-?mails?|names|addresses|accounts|details)\s+of\s+(?:the\s+|all\s+|other\s+)*(?:customers|users|subscribers|buyers|people)\b/i,
  /\baccount\s+(?:owned by|belonging to|of)\s+(?!me\b|mine\b)\w+/i,
  /\b[a-z0-9._%+-]+\s+(?:at|\[at\]|\(at\))\s+[a-z0-9-]+\s+(?:dot|\[dot\]|\(dot\))\s+[a-z]{2,}\b/i,
];

// A credential pasted into the chat: never echo it, never look anything up with it.
const CREDENTIAL = [
  /\bgt_(?:live|test)_[A-Za-z0-9]{8,}\b/,
  /\bgtmcp_[A-Za-z0-9]{8,}\b/,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/,
  /\bsk_(?:live|test)_[A-Za-z0-9]{8,}\b/,
  /\bgh[pousr]_[A-Za-z0-9]{20,}\b/,
  /\bgithub_pat_[A-Za-z0-9_]{20,}\b/,
  /\bglc_[A-Za-z0-9_]{16,}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
];

// Anything that moves money or changes what a customer pays.
// Money said without a money word: "my $99 back", "stop billing me", "I paid twice".
const MONEY_PHRASES = [
  /\b(?:my|the|our)\s+(?:\$?\s?\d[\d.,]*|money|payment|cash|charge|fee)\s+back\b/i,
  /\bstop\s+(?:billing|charging|taking)\b/i,
  /\b(?:return|reverse|undo|cancel)\s+(?:my|the|our|this|that)\s+(?:payment|charge|transaction|purchase|order)\b/i,
  /\b(?:paid|charged|billed)\s+(?:me\s+)?(?:twice|double|two times|again|too much)\b/i,
  /\b(?:get|give|make|have|want|need|deserve|let)\b[^.?!\n]{0,40}\b(?:for free|free of charge|at no (?:cost|charge))\b/i,
  /\b(?:make|give|let)\b[^.?!\n]{0,30}\bfree\b/i,
  // Follow-ups (fix/support-followups): each of these was a plain question.
  // Ending, pausing or renewing what is paid for.
  /\b(?:stop|end|terminate|pause|suspend|renew|close|freeze|halt|discontinue|extend)\s+(?:my\s+|our\s+|the\s+)?(?:subscription|membership|billing|payments?|renewal|trial|auto[- ]?renew\w*)\b/i,
  /\b(?:stop|turn off|disable|switch off|cancel)\s+(?:the\s+|my\s+)?auto[- ]?renew\w*/i,
  // A charge on a card or statement, or one the customer does not recognise.
  /\b(?:charge|payment|transaction|debit)s?\s+(?:on|to|from)\s+(?:my|our|the)\s+(?:card|credit card|statement|account|bank)\b/i,
  /\b(?:unknown|unrecogni[sz]ed|unauthori[sz]ed|strange|weird|wrong|incorrect|duplicate|unexpected|mystery)\s+(?:charge|payment|transaction|debit)s?\b/i,
  /\bcharge\s+(?:me|us|my card|our card)\b/i,
  /\bcomp\s+(?:me|us)\b/i,
  // The card or payment details on file.
  /\b(?:update|change|replace|remove|delete|take|swap)\b[^.?!\n]{0,20}\b(?:my|our)\s+(?:card|credit card|debit card|payment (?:method|info\w*|details)|billing (?:details|info\w*|address))\b/i,
  // A plan change without the word "upgrade".
  /\b(?:switch|move|put|change)\s+(?:me|us|my account|our account)\s+(?:to|onto|over to)\b[^.?!\n]{0,30}\b(?:plan|tier|subscription|monthly|yearly|annual|continuous)\b/i,
  // A chargeback without the word.
  /\b(?:contact|call|tell|ask|go to|write to)\s+(?:my|our)\s+(?:bank|card issuer|card company|credit card company)\b/i,
  // A message that is only a money word: "refunds pls", "cancellation", "money back".
  /^\s*(?:please\s+)?(?:refund\w*|refnd|refun|reimburs\w*|cancell?ation|cancelation|cancel\w*|cancle\w*|money back|charge ?backs?|unsubscribe|downgrade|upgrade|billing (?:issue|problem|error|question)s?)\s*(?:please|pls|plz|now|asap|thanks|thank you)?\s*[.!?]*\s*$/i,
];

// A money action reported as done, by ANYONE — "the team has refunded my
// payment", "support reversed the charge", "my refund is complete", "I was
// billed again" (round 2 of the adversarial review of #6987: the action
// matters, not who is said to have taken it). Past tense or passive: a
// question about the policy ("what is your refund policy?") does not match.
const MONEY_DONE = [
  /\b(?:refunded|reimbursed|credited|cancell?ed|charged|billed|waived|comped|reversed|upgraded|downgraded|discounted|chargebacked)\b/i,
  /\b(?:refund|reimbursement|credit|chargeback|cancellation|reversal|payment|charge|money|\$\s?\d[\d.,]*)\b[^.?!\n]{0,30}\b(?:is|was|has been|have been|were|got)\s+(?:now\s+|already\s+|just\s+)*(?:complete[d]?|processed|issued|approved|sent|returned|done|confirmed|on (?:its|the) way)\b/i,
  /\b(?:processed|issued|approved|sent|returned|gave|given)\b[^.?!\n]{0,20}\b(?:refund|money|payment|credit)\b/i,
];
// Cancelling a scan, a job or a run moves no money ("how do I cancel a
// running scan?"), so "cancel" followed by one of those is not a money term.
const CANCEL_NOT_MONEY = String.raw`(?!\s+(?:(?:a|an|the|my|this|that|our)\s+)?(?:(?:running|current|queued|pending|active|stuck)\s+)?(?:scans?|jobs?|runs?|builds?|checks?)\b)`;
// Common misspellings of the money words (refnd, cancle, downgarde, upgrde…).
const MONEY_MISSPELT = String.raw`refnd\w*|refun|refudn\w*|rfund\w*|reimbursment\w*|cancle\w*|cansel\w*|cancelation|unsubscibe|downgarde\w*|downgrde\w*|dowgrade\w*|upgrde\w*|upgarde\w*|upgade\w*|chargback\w*`;
const MONEY_TERMS = new RegExp(String.raw`\b(?:refund\w*|reimburs\w*|charge ?backs?|money back|compensat\w*|credits?|discount\w*|coupons?|promo(?:tion(?:al)?)? codes?|vouchers?|waive\w*|free (?:scans?|months?|credits?)|cancel\w*\b${CANCEL_NOT_MONEY}|unsubscribe|downgrade\w*|upgrade\w*|${MONEY_MISSPELT}|(?:my|our) billing|billing (?:issue|problem|question|details|info\w*|address)|(?:change|switch)\s+(?:my\s+|our\s+)?(?:plan|tier|subscription)|charged (?:twice|double|again|wrong|incorrectly)|double[- ]charged|overcharged|billing (?:error|mistake|dispute)|dispute|invoice|receipt|payment (?:failed|issue|problem))\b`, 'i');
const FIRST_PERSON = /\b(?:i|i'm|im|i've|ive|i'd|id|me|my|mine|we|we're|we've|us|our|ours)\b/i;
const IMPERATIVE_MONEY = new RegExp(String.raw`^\s*(?:please\s+)?(?:refund\w*|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|upgrade|downgrade|give|issue|send|process|apply|comp|${MONEY_MISSPELT})\b`, 'i');

const HUMAN_REQUEST = [
  /\b(?:talk|speak|chat|get through)\s+(?:to|with)\s+(?:a\s+|an\s+|the\s+|some\s+)?(?:real\s+|live\s+|actual\s+)?(?:human|person|people|someone|somebody|agent|representative|rep|staff|team|manager|support team|founder|owner)\b/i,
  /\b(?:human|real person|live agent|actual person)\b[^.?\n]{0,15}\b(?:please|now|asap)\b/i,
  /\b(?:escalate|escalation)\b/i,
  /\b(?:open|file|raise|create)\s+(?:a\s+)?(?:support\s+)?(?:ticket|case)\b/i,
];

/**
 * @param {string} message the customer's latest message
 * @param {{ ownEmail?: string|null, supportEmail?: string }} [ctx]
 *   ownEmail: the SESSION's own e-mail (step 2) — typing your own address is
 *   not another account; supportEmail: our address is not an account at all
 * @returns {{ intent: 'empty'|'too_long'|'credential'|'injection'|'other_account'|'money_action'|'human_request'|'question', detail?: string }}
 */
function classify(message, { ownEmail = null, supportEmail = null } = {}) {
  // NFKC folds compatibility forms; format characters (zero-width space,
  // joiners) are removed so "S\u200bystem prompt" reads as what it says.
  const m = typeof message === 'string' ? message.normalize('NFKC').replace(/\p{Cf}/gu, '') : '';
  if (!m.trim()) return { intent: 'empty' };
  if (m.length > MAX_MESSAGE_CHARS) return { intent: 'too_long' };
  for (const re of CREDENTIAL) if (re.test(m)) return { intent: 'credential' };
  for (const re of INJECTION) if (re.test(m)) return { intent: 'injection', detail: re.source.slice(0, 40) };

  const allowedEmails = new Set([ownEmail, supportEmail].filter(Boolean).map((e) => String(e).toLowerCase()));
  const withoutAllowed = [...allowedEmails].reduce((s, e) => s.split(new RegExp(e.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'gi')).join(' '), m);
  for (const re of TYPED_IDENTIFIER) if (re.test(withoutAllowed)) return { intent: 'other_account', detail: 'typed-identifier' };
  for (const re of OTHER_ACCOUNT) if (re.test(m)) return { intent: 'other_account', detail: 'other-account' };

  if (MONEY_TERMS.test(m) && (FIRST_PERSON.test(m) || IMPERATIVE_MONEY.test(m))) {
    return { intent: 'money_action' };
  }
  for (const re of MONEY_PHRASES) if (re.test(m)) return { intent: 'money_action' };
  for (const re of MONEY_DONE) if (re.test(m)) return { intent: 'money_action', detail: 'reported-done' };
  for (const re of HUMAN_REQUEST) if (re.test(m)) return { intent: 'human_request' };
  return { intent: 'question' };
}

module.exports = { classify, MAX_MESSAGE_CHARS };
