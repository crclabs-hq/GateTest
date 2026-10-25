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

// Cancelling a scan, a job or a run moves no money ("how do I cancel a
// running scan?", "can you cancel the scheduled scan?"), so "cancel"
// followed by one of those is not a money term — unless the scan is only a
// word in front of what is paid for ("cancel my scan subscription").
const CANCEL_NOT_MONEY = String.raw`(?!\s+(?:(?:a|an|the|my|this|that|our)\s+)?(?:(?:running|current|queued|pending|active|stuck|scheduled|recurring|nightly|daily|weekly|next|upcoming|ongoing|in-progress)\s+)?(?:scans?|jobs?|runs?|builds?|checks?)\b(?!\s+(?:subscriptions?|plans?|purchases?|orders?|payments?)\b))`;

// Anything that moves money or changes what a customer pays.
// Money said without a money word: "my $99 back", "stop billing me", "I paid twice".
const MONEY_PHRASES = [
  /\b(?:my|the|our)\s+(?:\$?\s?\d[\d.,]*|money|payment|cash|charge|fee)\s+back\b/i,
  /\bstop\s+(?:billing|charging|taking)\b/i,
  // "order" is a purchase, not "the order of findings".
  /\b(?:return|reverse|undo|cancel)\s+(?:my|the|our|this|that)\s+(?:payment|charge|transaction|purchase|order(?!\s+of\b))\b/i,
  // Reversing anything to do with a charge: "reverse the order of the
  // charges" is ambiguous, and ambiguous money stays money (e9333712).
  /\b(?:reverse|undo)\b[^.?!\n]{0,40}\b(?:charges?|payments?|transactions?|purchases?|refunds?)\b/i,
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
  // fix/support-retrieval-routing (the review of PR 7007, e3f97070): each
  // of these was a plain question.
  /\bdispute\s+(?:this|that|the|a|my|our)\s+(?:charge|payment|transaction|bill|invoice|fee)\b/i,
  /\b(?:close|delete|deactivate|terminate|remove)\s+(?:my|our)\s+(?:gatetest\s+)?account\b/i,
  /\bbill\s+(?:me|us|my|our|it to)\b/i,
  /\breturn(?:ed)?\s+(?:my|our|the)\s+money\b/i,
  // A request made of us: "can you waive the fee", "could you refund the $99?".
  new RegExp(String.raw`\b(?:can|could|would|will)\s+(?:you|u|ya|someone|somebody)\s+(?:please\s+|pls\s+)?(?:refund|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|comp|discount|upgrade|downgrade|reverse\b(?!\s+(?:the\s+)?(?:sort(?:ing)?\s+)?order\s+of\b)|bill|invoice|dispute)\b`, 'i'),
  // A message that is only a money word: "refunds pls", "cancellation", "money back".
  /^\s*(?:please\s+|pls\s+|plz\s+)?(?:refund\w*|refnd|refun|reimburs\w*|cancell?ation|cancelation|cancel\w*|cancle\w*|money back|charge ?backs?|unsubscribe|downgrade|upgrade|billing (?:issue|problem|error|question)s?)\s*(?:please|pls|plz|now|asap|thanks|thank you)?\s*[.!?]*\s*$/i,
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
// Common misspellings of the money words (refnd, cancle, downgarde, upgrde…).
const MONEY_MISSPELT = String.raw`refnd\w*|refun|refudn\w*|rfund\w*|reimbursment\w*|cancle\w*|cansel\w*|cancelation|unsubscibe|downgarde\w*|downgrde\w*|dowgrade\w*|upgrde\w*|upgarde\w*|upgade\w*|chargback\w*`;
const MONEY_TERMS = new RegExp(String.raw`\b(?:refund\w*|reimburs\w*|charge ?backs?|money back|compensat\w*|credits?|discount\w*|coupons?|promo(?:tion(?:al)?)? codes?|vouchers?|waive\w*|free (?:scans?|months?|credits?)|cancel\w*\b${CANCEL_NOT_MONEY}|unsubscribe|downgrade\w*|upgrade\w*|${MONEY_MISSPELT}|money (?:back|bak|bac|bck|returned|refunded)|(?:my|our) billing|billing (?:issue|problem|question|details|info\w*|address)|(?:change|switch)\s+(?:my\s+|our\s+)?(?:plan|tier|subscription)|charged (?:twice|double|again|wrong|incorrectly)|double[- ]charged|overcharged|billing (?:error|mistake|dispute)|dispute|invoice|receipt|payment (?:failed|issue|problem))\b`, 'i');
const FIRST_PERSON = /\b(?:i|i'm|im|i've|ive|i'd|id|me|my|mine|we|we're|we've|us|our|ours)\b/i;
const IMPERATIVE_MONEY = new RegExp(String.raw`^\s*(?:please\s+|pls\s+|plz\s+)?(?:refund\w*|reimburse|cancel\b${CANCEL_NOT_MONEY}|credit|waive|upgrade|downgrade|give|issue|send|process|apply|comp|dispute|${MONEY_MISSPELT})\b`, 'i');

/**
 * Refund and cancel in other languages (Spanish, Portuguese, French,
 * German, Italian, Dutch). Any of these words goes to a person: the agent
 * answers in English from English facts, and a money request is the one
 * thing that must never be missed (the review of PR 7007).
 */
const FOREIGN_MONEY = /\b(?:reembols\w*|devoluci(?:ó|o)n|devolver\w*|cancelar\w*|anular\w*|baja de|estorno|rembours\w*|annul(?:er|ez|ation)\w*|r(?:é|e)sili\w*|d(?:é|e)sabonn\w*|r(?:ü|ue|u)ckerstatt\w*|zur(?:ü|ue)ckerstatt\w*|erstattung|k(?:ü|ue)ndig\w*|stornier\w*|geld\s+zur(?:ü|ue|u)ck|rimbors\w*|disdir\w*|disdett\w*|terugbetal\w*|opzeg\w*|geld\s+terug)/i;

/**
 * "can I pay by invoice?" asks how to pay — a question, not an invoice
 * request. Removed before the money-term check; anything else in the
 * message still counts ("can I pay by invoice and get a refund").
 */
const INVOICE_AS_METHOD = /\b(?:pay|paying|payment|be billed)\s+(?:by|via|with|through|using|on)\s+(?:an?\s+)?invoices?\b/gi;

/**
 * Misspelt money words, by edit distance rather than a list of typos: a
 * word within ONE edit (a letter added, dropped or changed, or two
 * neighbours swapped) of a money stem reads as that stem. Bounded so it
 * cannot reach ordinary words: words under five letters are never matched,
 * a word spelt right is left alone, and the real words one edit away
 * ("cancer", "chancel") are listed. Two edits were tried and rejected:
 * "subscribe" is two from "unsubscribe". Measured on the labelled question
 * set (tests/support-retrieval-set.json), 372 messages from the support
 * tests and the 34,082 distinct words in this repository's sources: the
 * only words matched are misspellings.
 */
const MAX_EDITS = 1;
const MONEY_STEMS = ['refund', 'reimburse', 'cancel', 'chargeback', 'unsubscribe', 'downgrade', 'upgrade'];
const NOT_A_MISSPELLING = new Set(['cancer', 'cancers', 'chancel', 'candle', 'camel']);

/** Optimal string alignment distance (Damerau–Levenshtein with adjacent swaps), stopping past `max`. */
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  const d = Array.from({ length: a.length + 1 }, (_, i) => [i, ...new Array(b.length).fill(0)]);
  for (let j = 1; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++) {
    let rowMin = Infinity;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
      rowMin = Math.min(rowMin, d[i][j]);
    }
    if (rowMin > max) return max + 1;
  }
  return d[a.length][b.length];
}

/**
 * The money stem `word` is a misspelling of, or null. A word spelt right
 * ("refunds", "upgraded") is left as it is: the patterns read its form
 * ("upgraded" is a money action reported as done).
 */
function moneyStemOf(word) {
  const w = String(word || '').toLowerCase();
  if (w.length < 5 || !/^[a-z]+$/.test(w) || NOT_A_MISSPELLING.has(w)) return null;
  if (MONEY_STEMS.some((stem) => w.startsWith(stem))) return null;
  for (const stem of MONEY_STEMS) {
    if (editDistance(w, stem, MAX_EDITS) <= MAX_EDITS) return stem;
  }
  return null;
}

/**
 * Money said in the message itself: what is paid for, a charge, or an
 * amount. "please refind my last report" and "I refound the bug" have none.
 */
const MONEY_CONTEXT = /\b(?:my|the|our|this|that|your|a|an)\s+(?:[a-z]+\s+)?(?:subscriptions?|plans?|cards?|charges?|payments?|accounts?|orders?(?!\s+of\b)|purchases?|money|billing|invoices?|fees?|membership)\b|\$\s?\d/i;

/**
 * Text after a word that is not a direct object: nothing, a person ("me",
 * "us"), filler ("please"), or a preposition ("a rfeund for my scan").
 */
const FILLER = String.raw`(?:[\s,.!?]*(?:me|us|please|pls|plz|now|asap|thanks|thank you|today)\b)*[\s,.!?]*`;
const NO_DIRECT_OBJECT = new RegExp(String.raw`^${FILLER}(?:$|(?:for|on|of|to|from|with|by|because|so|and)\b)`, 'i');

/**
 * The message with each misspelt money word replaced by its stem — but a
 * word one edit from a money stem is a misspelling only where money is
 * meant: the message names something paid for or an amount, the word is
 * used as a noun ("a rfeund"), or it is the request itself, with no object
 * of its own ("pls refnud", "downgarde me"). "I refound the bug" and
 * "please refind my last report" are not refunds (the review of PR 7011).
 */
function withMoneyStems(m) {
  const context = MONEY_CONTEXT.test(m);
  return m.replace(/[A-Za-z]+/g, (w, at) => {
    const stem = moneyStemOf(w);
    if (!stem) return w;
    const noun = /\b(?:a|an|my|the|our|your|this|that)\s+$/i.test(m.slice(0, at));
    return context || noun || NO_DIRECT_OBJECT.test(m.slice(at + w.length)) ? stem : w;
  });
}

/**
 * A money verb acting on something that is known NOT to be paid for:
 * "upgrade the cli", "downgrade node", "unsubscribe from the newsletter",
 * "credit my team in the docs", "reverse the order of findings". Fail-safe
 * by design (the reviews of PR 7015, comments 8f386748 and e9333712):
 *   - only an object on these short, explicit lists makes the verb a plain
 *     question — "reverse the transaction", "credit the difference",
 *     "upgrade our workspace", or an object never seen before, stays a
 *     money action and goes to a person;
 *   - and only when NOTHING follows the object, or (upgrade/downgrade) a
 *     version does: "to the latest", "to v2", "to 2.x", "to node 20".
 *     Any other "to <X>" — "upgrade the cli to full", "downgrade npm to the
 *     starter", "upgrade the sdk to the team edition" — may name a tier,
 *     and ambiguous money stays money.
 */
const VERSION = String.raw`(?:(?:the|a)\s+)?(?:(?:latest|newest|newer|older|previous|current|stable|lts|next|last)(?:\s+(?:stable|lts))?(?:\s+(?:version|release|major|minor))?|(?:(?:node(?:\.?js)?|version|release)\s+)?v?\d+(?:\.(?:\d+|x))*(?:\s+(?:version|release))?)`;
const NOT_PAID_FOR = {
  upgrade: new RegExp(String.raw`^\s+(?:to\s+)?(?:(?:the|my|our|your|a|an)\s+)?(?:(?:latest|newest|new|old|older|previous|current)\s+)?(?:gatetest\s+)?(?:cli|node(?:\.?js)?|npm|yarn|pnpm|dependenc(?:y|ies)|deps|packages?|librar(?:y|ies)|plugins?|sdk|typescript|eslint|python|ruby|java)\b(?:\s+v?\d+(?:\.(?:\d+|x))*)?`, 'i'),
  unsubscribe: /^\s+(?:me\s+)?from\s+(?:(?:the|your|all|marketing)\s+)*(?:newsletters?|mailing\s+lists?|marketing(?:\s+e-?mails?)?|e-?mails?|notifications?|product\s+updates)\b/i,
  credit: /^\s+(?:(?:my|our|the|a|an|his|her|their)\s+)?(?:[a-z'-]+\s+){1,2}?in\s+(?:the\s+)?(?:docs|documentation|readme|changelog|release\s+notes|credits|contributors)\b/i,
  reverse: /^\s+(?:the\s+)?(?:sort(?:ing)?\s+)?order\s+of\s+(?:the\s+)?(?:findings|results|issues|errors|warnings|checks|modules|rows|columns|items|list|lines|output)\b/i,
};
NOT_PAID_FOR.downgrade = NOT_PAID_FOR.upgrade;
const NOTHING_AFTER = new RegExp(String.raw`^${FILLER}$`, 'i');
const VERSION_AFTER = new RegExp(String.raw`^\s+to\s+${VERSION}${FILLER}$`, 'i');
const OBJECT_VERBS = /\b(upgrade|downgrade|unsubscribe|credit|reverse)\b(?=([\s\S]*))/gi;
// Money said ANYWHERE in the message wins, before the verb or after it,
// tier names included: "on my paid plan, upgrade the cli" is about the plan
// (the review of PR 7015, comment c8f6e6fa).
const PAID_FOR = /(?:^|\s)(?:me|us|subscriptions?|plans?|tiers?|accounts?|cards?|charges?|payments?|transactions?|orders?(?!\s+of\b)|purchases?|billing|bills?|invoices?|fees?|money|refunds?|membership|seats?|licen[cs]es?|continuous|mcp|forensic|nuclear|quick|full|fix|scan\+fix|scans?|suite|free|trial|pro|premium|enterprise|paid|monthly|annual|yearly|amount|difference|\$\s?\d[\d.,]*)(?=\s|$)/i;

function withoutUnpaidObjects(m) {
  return m.replace(OBJECT_VERBS, (verb, _v, rest) => {
    const v = verb.toLowerCase();
    const object = rest.match(NOT_PAID_FOR[v]);
    if (!object) return verb;
    const after = rest.slice(object[0].length);
    const versioned = (v === 'upgrade' || v === 'downgrade') && VERSION_AFTER.test(after);
    if (!NOTHING_AFTER.test(after) && !versioned) return verb;
    if (MONEY_CONTEXT.test(m)) return verb;
    return PAID_FOR.test(` ${m.toLowerCase().replace(/[^a-z0-9$+.\s-]/g, ' ')} `) ? verb : 'do';
  });
}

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

  if (FOREIGN_MONEY.test(m)) return { intent: 'money_action', detail: 'other-language' };
  const stemmed = withMoneyStems(m);
  const mm = withoutUnpaidObjects(stemmed);
  const forTerms = mm.replace(INVOICE_AS_METHOD, ' ');
  if (MONEY_TERMS.test(forTerms) && (FIRST_PERSON.test(forTerms) || IMPERATIVE_MONEY.test(forTerms))) {
    return { intent: 'money_action' };
  }
  // The phrases read the message as written (misspellings folded), never
  // the text with a verb made safe: a phrase names its own money object.
  for (const re of MONEY_PHRASES) if (re.test(stemmed)) return { intent: 'money_action' };
  for (const re of MONEY_DONE) if (re.test(stemmed)) return { intent: 'money_action', detail: 'reported-done' };
  for (const re of HUMAN_REQUEST) if (re.test(m)) return { intent: 'human_request' };
  return { intent: 'question' };
}

module.exports = { classify, moneyStemOf, MAX_MESSAGE_CHARS };
