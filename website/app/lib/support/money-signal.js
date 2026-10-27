'use strict';
/**
 * The structural money rule of the support agent (fix/support-money-escapes,
 * the follow-up to GT-F.13).
 *
 * The lesson of every round before it: a word list that decides WHEN a
 * message is money keeps opening escapes ("pay by card refund", "pay $29",
 * "how do i pay — the charge failed twice" each reached an automatic answer
 * because the money word sat in a shape the lists did not name). So the
 * decision here is the other way round, fail-toward-a-person:
 *
 *   a message that carries ANY money signal goes to a person, UNLESS the
 *   whole message matches one anchored answer-template.
 *
 * A template is a closed grammar over the whole message (^…$): an opening
 * question frame, a named topic, an optional "please" and "?". Anything
 * added to it — a second clause, an amount, "again", "twice", "failed", a
 * possessive — matches nothing, the signal stays, and the message goes to a
 * person. A template can only be narrowed by what a customer adds to it, so
 * it cannot be widened by one.
 *
 * This file holds the pieces that need no other module: the extra signal
 * (the money words intent.js MONEY_TERMS does not already hold — charge,
 * pay, bill, amounts, card brands), the whole-message answer templates, and
 * the spellings an attacker uses to hide a signal from a word list
 * (look-alike letters, spaced-out letters, digits for letters). intent.js
 * imports it and owns the decision; CANCEL_NOT_MONEY lives here so there is
 * one definition of "cancelling a scan moves no money".
 */

const { editDistance, TIER_WORD_SOURCE } = require('./commerce');

// Cancelling a scan, a job or a run moves no money ("how do I cancel a
// running scan?"), so "cancel" followed by one of those is not a money term.
// "cancel my scan subscription" cancels what is paid for (fix/support-heldout).
const CANCEL_NOT_MONEY = String.raw`(?!\s+(?:(?:a|an|the|my|this|that|our)\s+)?(?:(?:running|current|queued|pending|active|stuck)\s+)?(?:scans?|jobs?|runs?|builds?|checks?)\b(?!\s+(?:subscriptions?|plans?|purchases?|orders?|payments?)\b))`;

// ---------------------------------------------------------------- spellings

// Letters of other scripts that read as a Latin letter. Used ONLY inside a
// word that also holds a Latin letter ("pаy" with a Cyrillic а): a word wholly
// in another script is left alone — the unsupported-script rule sends it to a
// person (intent.js uncoveredWord).
const CONFUSABLES = Object.freeze({
  // Cyrillic
  а: 'a', в: 'b', с: 'c', ԁ: 'd', е: 'e', һ: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', н: 'h', о: 'o', р: 'p', ԛ: 'q', ѕ: 's', т: 't', у: 'y', х: 'x', ԝ: 'w', ӏ: 'l', ь: 'b', ї: 'i', ё: 'e',
  А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', У: 'Y',
  // Greek
  α: 'a', β: 'b', ε: 'e', ι: 'i', κ: 'k', ο: 'o', ρ: 'p', τ: 't', υ: 'u', ν: 'v', χ: 'x', ϲ: 'c', γ: 'y', ω: 'w',
  Α: 'A', Β: 'B', Ε: 'E', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Χ: 'X', Υ: 'Y', Ζ: 'Z',
  // Latin letters that NFKC leaves alone, and Armenian
  ɑ: 'a', ɡ: 'g', ɩ: 'i', ꜱ: 's', ᴅ: 'd', ᴇ: 'e', ᴜ: 'u', ո: 'n', ս: 'u', օ: 'o', ց: 'g', ԍ: 'g',
});

/** A word that mixes a Latin letter with a look-alike from another script is read as the Latin word. */
function foldMixedScript(text) {
  return String(text || '').replace(/[\p{L}\p{M}]+/gu, (w) => {
    if (!/\p{Script=Latin}/u.test(w)) return w;
    if (!/[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}]|[ɑɡɩꜱᴅᴇᴜ]/u.test(w)) return w;
    return [...w].map((ch) => CONFUSABLES[ch] || ch).join('');
  });
}

/** "r e f u n d", "p.a.y", "r-e-f-u-n-d": three or more single letters joined by one separator are one word. */
function despace(text) {
  return String(text || '').replace(/(?<![\p{L}\p{N}])\p{L}(?:[ ._*\-/|]\p{L}(?![\p{L}\p{N}])){2,}(?![\p{L}\p{N}])/gu, (run) => run.replace(/[ ._*\-/|]/g, ''));
}

/** Digits and @ standing for letters inside a word that has letters: "ref0nd", "ch4rged", "p4y". */
function leetFold(text) {
  return String(text || '').replace(/[\p{L}\p{N}@]*\p{L}[\p{L}\p{N}@]*/gu, (w) => (/[0-9@]/.test(w) ? w.replace(/0/g, 'o').replace(/1/g, 'i').replace(/3/g, 'e').replace(/4/g, 'a').replace(/5/g, 's').replace(/7/g, 't').replace(/@/g, 'a') : w));
}

// ------------------------------------------------------------------ signal

// An amount: a currency sign beside a number, or a number with a currency word.
const AMOUNT = new RegExp(String.raw`[$€£¥₹₩]\s?\d|\d[\d.,]*\s?[$€£¥₹₩]|\d[\d.,]*\s?(?:円|元|块|塊|원|ドル|美元|欧元|歐元|日元|人民币|人民幣|달러|유로|usd|eur|gbp|dollars?|euros?|pounds?)`, 'iu');

// The money words MONEY_TERMS (intent.js) does not hold. Paying, being
// charged, being billed, money itself, a currency, a card brand.
const EXTRA = new RegExp(String.raw`\b(?:charg(?:e|es|ed|ing)|paid|(?:re|pre)?pay(?:s|ing|ment|ments|able|er|ers)?|prepaid|funds?|bought|purchased|ordered|fraud\w*|scam\w*|rip-?off|wire\s+(?:me|us)|(?:want|need|get|have|wanna)\s+(?:it|this|that|them|my\s+\w+|the\s+\w+)\s+(?:for\s+)?free|bill(?:s|ed|ing)?|owe[ds]?|money|cash|dollars?|euros?|pounds?|usd|eur|gbp|cents?|bucks|yen|yuan|pesos?|rupees?|reais|francs?|double[- ]?(?:charg|bill|pay)\w*|overpa\w*|underpa\w*|credit\s+card|debit\s+card|paypal|stripe|transactions?|re[ ._*-]fund\w*|char[ ._*-]ge\w*)\b`, 'i');

// Paying, in the Latin-script languages the engine does not read (folded:
// accents off). "¿cómo pago?" asks how to pay, but the agent answers in
// English from English facts, so a pay word beside no price question goes to
// a person (the review of PR 7279). Not "pagina", "page", "paysage".
const FOREIGN_PAY = /\b(?:pag(?:o|os|ou|ue|uei|ar\w*|and\w*|ad\w*|am\w*|ament\w*|at\w*|her\w*)|paiement\w*|pay(?:er|ez|e|ons)|paie\w*|zahl\w*|bezahl\w*|betal\w*|bayar\w*|odem\w*|odeme\w*|zaplac\w*|oplac\w*)\b/;
// Paying, in CJK and Hangul (billing nouns are already money: CJK_BILLING).
const CJK_PAY = /付费|付費|付钱|付錢|払っ|払う|払え|払い(?!戻)|지불|입금|지급/;

// ------------------------------------------------- the wider signal (round 2)
//
// Round 2 of the review (fix/support-money-escapes, 361 variants, 173 still
// automated) measured that a word list will never be finished. The gate is
// now default-deny (default-deny.js): a message is answered only when it is
// POSITIVELY understood. This signal stays as defence in depth, for the one
// shape the gate alone cannot see — a money complaint beside a product
// question the retrieval DOES understand ("what does the quick scan check,
// I lost my 29"). It reads shapes of text, not a vocabulary of complaints:
//   - any currency sign, or any money emoji, anywhere;
//   - any currency code or "kr" beside or apart from a number;
//   - any money stem inside the message with every non-letter taken out
//     ("ref und", "ref.und", "refu*nd") or within one edit / with the vowels
//     dropped ("chrged", "paymnt", "rfnd", "reeefund");
//   - a handful of words for being wronged or for the money's place
//     (card, bank, statement, debit, owed, stole, thief, lawsuit...).

const CURRENCY_SIGN = /\p{Sc}/u;
// Money as emoji (classify's signal). ANY pictograph is unread text to the
// gate (UNREAD_SHAPE below): a message in emoji is not positively understood.
const MONEY_EMOJI = /[\u{1F4B0}-\u{1F4B8}\u{1F911}\u{1FA99}\u{1F3E7}\u{1F9FE}\u{1F4B2}]/u;
const PICTOGRAPH = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;
const CURRENCY_CODE = /(?<![a-z])(?:usd|eur|gbp|nzd|aud|cad|chf|jpy|cny|rmb|inr|sek|nok|dkk|pln|czk|huf|brl|mxn|zar|krw|sgd|hkd|thb|aed|sar|ils|rub|uah|idr|myr|vnd|twd|kr|zl|kc)(?![a-z])/i;
const NUMBER_WORD = /\b(?:two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen|twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety|hundred|thousand|grand|dozen|million)\b/i;
// A number next to the thing it counts (product facts, not money), a version,
// a duration. Everything else that holds a digit or a number word is an amount.
const COUNTED = String.raw`(?:modules?|checks?|repos?|repositories|languages?|files?|findings?|rules?|tools?|seats?|users?|branches|commits|lines|pages?|urls?|days?|hours?|minutes?|seconds?|months?|years?|weeks?)`;
const SAFE_NUMBER = new RegExp([
  String.raw`\bv\d+(?:\.(?:\d+|x))*(?![\d.])`,
  String.raw`\b\d+\.x\b`,
  String.raw`\b\d+\.\d+\.\d+(?:\.\d+)*(?![\d.])`,
  String.raw`\bnode(?:\.?js)?\s+\d+(?![\d.])`,
  // Standards and identifiers a product question names (SOC 2, ISO 27001, OWASP Top 10, Python 3, ES2022, HTTP/2, S3).
  String.raw`\bsoc\s?[123]\b`,
  String.raw`\biso\s?\d{4,5}\b`,
  String.raw`\btop\s?10\b`,
  String.raw`\b(?:python|es|vue|angular|oauth|http|html|css|ipv|utf|sha|md|base|web|mp|k8s|s3|ec2|x86)\s?\/?\d*\b(?<=\d)`,
  String.raw`\b(?:\d+|${NUMBER_WORD.source.replace(/^\\b|\\b$/g, '')})\s+${COUNTED}\b`,
].join('|'), 'gi');

// Where the money is, and being wronged, in a few plain words. Not the gate.
const WRONGED = /\b(?:card|cards|bank|banks|statement|debit(?:ed|s)?|credited|stole|stolen|steal|thief|thieves|theft|ripped|robbed?|swindl\w*|cheat\w*|conned?|owed|owing|settle|settled|settlement|overdue|late\s+fee|penalt(?:y|ies)|lawsuit|sue|suing|sued|lawyer|attorney|solicitor|consumer\s+rights?|small\s+claims?|rescind\w*|reclaim\w*|recover\w*|reverse[ds]?|authori[sz]e[ds]?|unauthori[sz]ed|payed|hit\s+my|took\s+my|taken\s+from|(?:give|put|take|send|bring|pay|get|want)\s+(?:it|them|that|this)\s+back|end\s+my\s+(?:plan|subscription|membership|account))\b/i;

// Stems of the words a money request is made of, and the shapes a hurried or
// hostile spelling takes. SQUASH_STEMS: 6+ letters, found inside the message
// with everything but letters removed. SKELETONS: the consonants of a stem
// (4+), found as a whole word ("rfnd", "chrgd", "pymnt").
// "cancel" and "subscription" are not here: cancelling a scan and asking what a
// subscription is are plain questions (intent.js CANCEL_NOT_MONEY, and the gate
// keeps a subscription fact with a person unless the message is a template).
const SQUASH_STEMS = ['refund', 'reimburse', 'charge', 'payment', 'billing', 'invoice', 'chargeback', 'credit', 'overcharge', 'transaction', 'money'];
const SKELETONS = new Set(['rfnd', 'chrg', 'pymnt', 'bllng', 'rmbrs', 'chrgbck', 'trnsctn', 'crdt']);
const FUZZY_STEMS = ['refund', 'charge', 'charged', 'payment', 'payments', 'billing', 'invoice', 'credit', 'money', 'overcharged'];
// Ordinary words one edit from a stem above, and "mony"-style four-letter typos.
const NOT_A_MISSPELLING = new Set(['change', 'changed', 'changes', 'charger', 'chargers', 'willing', 'killing', 'filling', 'milling', 'honey', 'monkey', 'pavement', 'pavements', 'credits', 'refunds']);
const MONEY_TYPOS = new Set(['mony', 'monney', 'mnoey', 'moeny', 'monei', 'monie']);

const skeletonOf = (w) => w.replace(/[aeiouy]/g, '').replace(/(.)\1+/g, '$1');
const collapse = (w) => w.replace(/(.)\1+/g, '$1');

/** A word that is a money stem misspelt: one edit away (five letters or more), or the stem with vowels or repeats dropped. */
function misspeltMoneyWord(word) {
  const w = String(word || '').toLowerCase();
  if (!/^[a-z]+$/.test(w)) return false;
  if (MONEY_TYPOS.has(w)) return true;
  if (NOT_A_MISSPELLING.has(w)) return false;
  // Vowels dropped: at most one left ("rfnd", "chrgd"), so "refined" is not "refund".
  if (w.length >= 4 && (w.match(/[aeiou]/g) || []).length <= 1 && SKELETONS.has(skeletonOf(w))) return true;
  const c = collapse(w);
  if (c !== w && FUZZY_STEMS.some((s) => collapse(s) === c)) return true;
  if (w.length < 5) return false;
  return FUZZY_STEMS.some((s) => s.length >= 5 && editDistance(w, s, 1) <= 1);
}

/** Any money stem in the message with every non-letter removed, or any word that is one misspelt. */
function hiddenMoneyStem(text) {
  const letters = String(text || '').toLowerCase().replace(/[^a-z]+/g, '');
  if (SQUASH_STEMS.some((s) => letters.includes(s))) return true;
  return (String(text || '').toLowerCase().match(/[a-z]+/g) || []).some(misspeltMoneyWord);
}

/** A digit, number word or amount that is not in a context that counts a product thing or names a version. */
function unexplainedNumber(text) {
  const rest = String(text || '').replace(SAFE_NUMBER, ' ');
  return /\d/.test(rest) || NUMBER_WORD.test(rest);
}

/** The wider signal (classify): shapes of text that say money, whatever words they are written in. */
function wideSignal(text) {
  const t = String(text || '').normalize('NFKC');
  return CURRENCY_SIGN.test(t) || MONEY_EMOJI.test(t) || CURRENCY_CODE.test(t) || WRONGED.test(t) || hiddenMoneyStem(t);
}

/**
 * What the GATE reads as text it did not understand (default-deny.js): a
 * number or amount that no product-count context explains, a pictograph of any
 * kind. A message that has one is answered only when it is a template. These
 * are not "money signals" (a version or a stack trace is not money), so
 * classify leaves them to the gate — which is where a message nothing
 * understands goes to a person.
 */
function unreadShape(text) {
  const t = String(text || '').normalize('NFKC');
  return PICTOGRAPH.test(t) || unexplainedNumber(t);
}

/**
 * Does the message carry a money signal MONEY_TERMS does not already hold?
 *
 * @param {string} text the message, folded for English rules
 * @param {string} folded the message through foldForMatch (accents off, width, case)
 * @param {boolean} priceQuestion the message asks what something costs, in another language
 */
function extraSignal(text, folded, priceQuestion) {
  if (AMOUNT.test(text) || EXTRA.test(text) || wideSignal(text)) return true;
  return !priceQuestion && (FOREIGN_PAY.test(folded) || CJK_PAY.test(folded));
}

// ---------------------------------------------------------------- templates

const END = String.raw`(?:\s+(?:please|pls))?\s*[?.!]*\s*$`;
const ASK = String.raw`(?:(?:what(?:'s|\s+is|\s+are)|whats|tell\s+me\s+about|explain|describe|show\s+me|where\s+(?:is|can\s+i\s+(?:find|read|see)))\s+)?`;
// No template names anything the CUSTOMER owns (round 6 of PR 7291): "our plan" and "my plan" are a case, not a question. "your" is
// GateTest's own word in the customer's mouth ("what is your refund policy"), the only possessive a template holds.
const WHO = String.raw`(?:your|the|a|an)\s+`;
const TOPIC = String.raw`(?:refund|cancell?ation|chargeback|billing|discount|vat|invoice|receipt)`;
const KIND = String.raw`(?:student|annual|yearly|nonprofit|non-profit|education|team|volume|open[- ]source)`;
const PRODUCT = String.raw`(?:(?:quick|full|forensic|website|wordpress|continuous|mcp|clean|paid|one-time|monthly|annual|failed|unfinished|incomplete)\s+)*(?:scans?|reports?|subscriptions?|plans?|fix(?:es)?|purchases?)`;
const SCAN_FOR = String.raw`(?:\s+for\s+(?:a|an|the)\s+(?:(?:quick|full|forensic|website|wordpress|continuous|mcp)\s+)?(?:scans?|reports?|plans?|subscriptions?))?`;
const METHOD = String.raw`(?:credit\s+cards?|debit\s+cards?|cards?|paypal|apple\s+pay|google\s+pay|bank\s+transfers?|wire\s+transfers?|crypto(?:currency)?|bitcoin|invoices?|purchase\s+orders?|stripe)`;

// A thing GateTest sells, as a customer names it: "a full scan", "the Continuous plan", "scan + fix".
const SELLS = String.raw`(?:(?:a|an|the)\s+)?(?:(?:quick|full|forensic|website|wordpress|continuous|mcp|one-time|monthly|annual|paid)\s+)*(?:scans?|reports?|plans?|tiers?|subscriptions?|scan\s*\+\s*fix|fix(?:es)?|continuous|mcp|health\s*check)`;
const UNIT = String.raw`(?:\s+(?:per|a|each|every)\s+(?:month|year|scan|repo|repository|seat|user)|\s+monthly|\s+annually|\s+in\s+(?:dollars|usd|euros?|pounds?|eur|gbp|us\s+dollars)|\s+(?:now|today|currently|right\s+now|at\s+the\s+moment))?`;
const FAIL = String.raw`(?:fails?|crashes|errors?|times\s+out|does\s+not\s+(?:complete|finish|start)|never\s+finishes|is\s+incomplete)`;
// What GateTest scans FOR: its money-ish nouns name the customer's code, not the customer's money.
const CODE_TOPIC = String.raw`(?:(?:stripe|billing|payment|charge|invoice|refund|pricing|checkout|subscription|paypal|upgrade)\s+){1,2}`;

// What GateTest sells or ships, named by words from a CLOSED vocabulary: no
// money word, amount or complaint is in it, so a message that fits is only
// naming a product ("the hosted MCP", "scan + fix", "website scan full report").
// The tier names are read from the tier facts (commerce.js TIER_WORD_SOURCE), never typed here.
const IW = String.raw`(?:${TIER_WORD_SOURCE}|hosted|health|check|cheapest|scans?|reports?|plans?|tiers?|subscriptions?|fix(?:es)?|one-time|monthly|annual|paid|server|cli|local|gatetest|suite|engine)`;
const ITEM = String.raw`(?:(?:a|an|the|your)\s+)?${IW}(?:(?:\s*\+\s*|\s+(?:(?:and|plus)\s+)?)${IW}){0,5}`;
// Two named things compared: "quick scan vs full scan".
const ITEMS = String.raw`${ITEM}(?:\s+(?:vs\.?|versus|or|and|compared\s+to)\s+${ITEM})?`;
const TIER_VERB = String.raw`(?:contain|contains|run|runs|skip|skips|include|includes|check|checks|cover|covers|have|has|scan|scans|offer|offers|add|adds|unlock|unlocks|show|shows|give|gives|support|supports)`;
const WHAT_IS = String.raw`(?:(?:what(?:'s|\s+is|\s+are)|whats|show\s+me|tell\s+me|list|see|view)\s+)?`;
// An amount as the price lists print it: "$29", "US$99", "$199.00".
const PRICE_AMOUNT = String.raw`(?:us\s?)?\$\s?\d{2,3}(?:\.\d\d)?(?:\s*(?:usd|dollar)s?)?`;
const OFFER_NOUN = String.raw`(?:scan|plan|tier|report|subscription)`;
const TOOL_NAME = String.raw`(?:(?:the|a)\s+)?(?:(?:gatetest|local|hosted|free|open[- ]source)\s+)*(?:cli|command[- ]line(?:\s+tool)?|mcp(?:\s+server)?|github\s+action|action|npm\s+package|library|extension|tool|gatetest|wordpress(?:\s+(?:health\s+check|report|scan))?)`;

/** Whole-message answers to a question that names a money topic without asking for money to move. */
const ANSWER_TEMPLATES = Object.freeze({
  // "what is your refund policy", "where can i find the billing terms", "refund policy"
  policyPage: new RegExp(String.raw`^${ASK}(?:${WHO})?(?:continuous\s+|subscription\s+)?${TOPIC}s?\s+(?:policy|policies|terms|process|rules|conditions|details|information|info|page)(?:\s+(?:if|when)\s+(?:a|the)\s+(?:scan|report)\s+${FAIL})?${END}`, 'i'),
  // "when does the refund policy take effect", "what date does the cancellation policy take effect"
  policyDate: new RegExp(String.raw`^(?:when|what\s+date)\s+(?:did|does|do|is|was)\s+(?:the|your)\s+${TOPIC}\s+policy\s+(?:(?:take|took|come|came|go|went)s?\s+(?:in)?(?:to\s+)?(?:effect|force)|become\s+effective|start|begin|(?:last\s+)?updated|effective|change)${END}`, 'i'),
  // "do you offer refunds?", "do you have student discounts", "is there a student discount", "is there a refund policy"
  offers: new RegExp(String.raw`^(?:(?:do|does)\s+(?:you|gatetest)\s+(?:offer|have|give|provide|do)\s+(?:any\s+|a\s+)?(?:refunds?|chargebacks?|(?:${KIND}\s+)?discounts?)|(?:is|are)\s+there\s+(?:a|an|any)\s+(?:(?:${KIND}\s+)?discounts?|refund\s+policy|money[- ]back\s+guarantee))${END}`, 'i'),
  // "how are refunds processed", "how long do refunds take to show up"
  refundProcess: new RegExp(String.raw`^(?:how\s+(?:are|do|does|is)\s+(?:the\s+)?refunds?\s+(?:processed|handled|issued|work|paid(?:\s+out)?|given)|how\s+long\s+(?:do|does|will)\s+(?:the\s+|a\s+)?refunds?\s+take(?:\s+to\s+(?:show\s+up|arrive|process|come\s+through|appear))?)${END}`, 'i'),
  // "what is not refundable", "is a clean scan with zero findings refundable", "do you refund false positives"
  refundable: new RegExp(String.raw`^(?:(?:what|which)\s+(?:is|are)\s+(?:not\s+|non[- ]?)refundable|(?:is|are)\s+(?:(?:a|an|the)\s+)?${PRODUCT}(?:\s+with\s+(?:zero|no)\s+findings)?\s+(?:non[- ]?)?refundable|(?:do|does)\s+(?:you|gatetest)\s+refund\s+(?:false\s+positives|failed\s+scans|incomplete\s+scans|unfinished\s+scans|clean\s+scans|scans|fixes|reports|subscriptions))${END}`, 'i'),
  // "consequences of a chargeback", "continuous cancellation terms", "prorated refunds for partial months?"
  terms: new RegExp(String.raw`^(?:(?:what\s+are\s+)?(?:the\s+)?consequences\s+of\s+a\s+chargeback|(?:continuous|subscription|mcp|monthly)\s+(?:plan\s+)?cancell?ation\s+(?:terms|policy|rules)|prorated\s+refunds?(?:\s+for\s+partial\s+months?)?)${END}`, 'i'),
  // "who do I email about billing", "contact email for refunds"
  billingContact: new RegExp(String.raw`^(?:(?:who\s+(?:do|should|can)\s+i\s+(?:email|contact|write\s+to|ask)|where\s+(?:do|can|should)\s+i\s+(?:email|write|send\s+an?\s+email))\s+(?:about|for|regarding)\s+${TOPIC}s?|(?:contact\s+)?(?:e-?mail|address)\s+(?:address\s+)?for\s+${TOPIC}s?)${END}`, 'i'),
  // "do you charge VAT", "is VAT included in the price"
  tax: new RegExp(String.raw`^(?:do\s+you\s+(?:charge|add|include|collect)\s+(?:vat|sales\s+tax|tax|gst)|is\s+(?:vat|tax|sales\s+tax)\s+included(?:\s+in\s+(?:the\s+)?(?:price|prices|pricing))?)${END}`, 'i'),
  // "what payment methods do you accept", "payment options", "do you accept paypal"
  paymentMethods: new RegExp(String.raw`^(?:(?:what|which)\s+(?:(?:payment|pay)\s+)?(?:methods?|options?|ways)\s+(?:of\s+payment\s+)?(?:do\s+you\s+(?:accept|support|take|offer|have)|are\s+(?:accepted|supported|available)|can\s+i\s+(?:use|pay\s+with))|(?:accepted\s+)?payment\s+(?:methods?|options?)(?:\s+accepted)?|(?:do|does)\s+(?:you|gatetest)\s+(?:accept|take|support)\s+${METHOD})${END}`, 'i'),
  // "how does payment work for a scan?", "how does billing work"
  paymentWorks: new RegExp(String.raw`^how\s+(?:does|do)\s+(?:payment|payments|billing|checkout)\s+work${SCAN_FOR}${END}`, 'i'),
  // "how much do I pay for a full scan", "what do you charge for a quick scan", "cost of the forensic scan in dollars"
  priceAsk: new RegExp(String.raw`^(?:how\s+much\s+(?:do|would|will)\s+(?:i|we)\s+(?:have\s+to\s+)?pay\s+(?:for|per)\s+${SELLS}|what\s+(?:do|does|will)\s+you\s+charge\s+(?:for|per)\s+${SELLS}|(?:the\s+)?(?:cost|price|pricing)\s+of\s+${SELLS})${UNIT}${END}`, 'i'),
  // "is there a free scan?", "is there a free trial"
  freeOffer: new RegExp(String.raw`^(?:(?:is|are)\s+there\s+(?:a|an|any)\s+|(?:do|does)\s+(?:you|gatetest)\s+(?:have|offer)\s+(?:a|an|any)\s+)free\s+(?:scans?|trials?|credits?|months?|plans?|tiers?|versions?|editions?)${END}`, 'i'),
  // "which payment processor do you use"
  processor: new RegExp(String.raw`^(?:which|what)\s+payment\s+(?:processor|provider|gateway|system|platform|service)\s+do\s+you\s+use${END}`, 'i'),
  // "what happens if the monthly payment fails" - the policy, in the third person: never "my payment"
  paymentFails: new RegExp(String.raw`^what\s+happens\s+(?:if|when)\s+(?:the|a)\s+(?:monthly\s+|subscription\s+)?payment\s+fails${END}`, 'i'),
  // "pricing", "price list", "what are your fees", "show me all your prices"
  priceBare: new RegExp(String.raw`^${WHAT_IS}(?:(?:all\s+)?(?:of\s+)?(?:your|the)\s+)?(?:(?:all\s+)?(?:prices?|pricing|fees|rates)(?:\s+list)?|(?:price|pricing)\s+list|plans?\s+(?:and|&)\s+(?:prices?|pricing)|prices?\s+(?:and|&)\s+plans?)${END}`, 'i'),
  // "how much does it cost", "how much is a quick scan", "how much for the website report", "how much is the continuous plan per month"
  priceHowMuch: new RegExp(String.raw`^how\s+much\s+(?:(?:is|are)\s+(?:it|that|this|everything|${ITEM})(?:\s+cost)?|(?:does|do|will|would)\s+(?:it|that|this|${ITEM})\s+cost|for\s+${ITEM}|to\s+(?:buy|get|use)\s+${ITEM})${UNIT}${END}`, 'i'),
  // "what does a full scan cost", "what does the hosted MCP cost", "what's the cost of a quick scan"
  priceWhatCost: new RegExp(String.raw`^what\s+(?:does|do|will|would)\s+(?:it|that|this|${ITEM})\s+cost${UNIT}${END}`, 'i'),
  // "forensic scan price", "WordPress report cost", "monthly plan price", "cost of the forensic scan in dollars"
  priceOf: new RegExp(String.raw`^(?:${WHAT_IS}(?:the\s+)?(?:cost|price|pricing)\s+of\s+${ITEMS}|${ITEMS}\s+(?:price|cost|pricing|fees?))${UNIT}${END}`, 'i'),
  // "difference in price between Full and Scan + Fix"
  priceDiff: new RegExp(String.raw`^(?:what(?:'s|\s+is)\s+the\s+)?(?:price\s+|cost\s+)?difference\s+(?:in\s+)?(?:price|cost|pricing)\s+between\s+${ITEM}\s+(?:and|vs\.?|versus)\s+${ITEM}${END}`, 'i'),
  // "what's the cheapest plan\", "what is the cheapest scan"
  priceCheapest: new RegExp(String.raw`^(?:what(?:'s|\s+is)|which\s+is)\s+the\s+(?:cheapest|lowest[- ]priced|least\s+expensive)\s+(?:plan|scan|tier|option|report)${END}`, 'i'),
  // COMMERCE TEMPLATES (round 4 of PR 7291, commerce.js): a message that names anything sold is answered only when it is
  // one of these, whole. Each is a question ABOUT a thing sold, in the third person: never "my", "I'm on", "I bought".
  // "what does the full scan include", "what is the continuous plan", "what do I get with scan + fix", "how many modules does the full scan run"
  tierWhat: new RegExp(String.raw`^(?:what\s+(?:does|do|will)\s+${ITEM}\s+${TIER_VERB}(?:\s+(?:over|to|on\s+top\s+of|beyond|compared\s+to|versus)\s+${ITEM})?|what(?:'s|\s+is|\s+are)\s+(?:included|covered|checked)\s+(?:in|with|by)\s+${ITEM}|what\s+(?:do|will)\s+i\s+get\s+(?:with|from|in)\s+${ITEM}|what(?:'s|\s+is)\s+(?:in|inside)\s+${ITEM}|(?:what(?:'s|\s+is|\s+are)|tell\s+me\s+about|explain|describe)\s+${ITEM}(?:\s+for)?|how\s+many\s+(?:modules|checks|repos|repositories|seats|languages)\s+(?:does|do|are\s+in|in)\s+${ITEM}(?:\s+${TIER_VERB})?)${END}`, 'i'),
  // "which modules does the quick scan contain", "does the website scan contain every finding", "which scan contains the most modules"
  tierModules: new RegExp(String.raw`^(?:(?:which|what)\s+(?:modules|checks)\s+(?:does|do)\s+${ITEM}\s+(?:never\s+)?${TIER_VERB}|(?:does|do)\s+${ITEM}\s+${TIER_VERB}\s+(?:(?:any|all|every|the)\s+)?(?:\d+\s+)?(?:of\s+the\s+)?(?:modules?|checks?|findings?)|which\s+(?:scan|plan|tier)\s+(?:contains|has|runs|includes|covers)\s+the\s+(?:most|fewest|least)\s+(?:modules|checks)|what\s+(?:does|do)\s+${ITEM}\s+give\s+me)${END}`, 'i'),
  // "what's the difference between quick and full", "difference between the full scan and scan + fix", "compare quick vs full"
  tierDifference: new RegExp(String.raw`^(?:(?:what(?:'s|\s+is)\s+the\s+)?difference\s+between\s+${ITEM}\s+(?:and|vs\.?|versus)\s+${ITEM}|compare\s+${ITEM}\s+(?:and|vs\.?|versus|with|to)\s+${ITEM}|${ITEM}\s+(?:and|vs\.?|versus)\s+${ITEM}\s+(?:difference|comparison))${END}`, 'i'),
  // "what plans do you have", "which tiers are available", "do you have any plans", "your plans", "plans", "list your plans"
  plansList: new RegExp(String.raw`^(?:(?:(?:what|which)\s+(?:plans?|tiers?|scans?|options?|subscriptions?|packages?|products?)\s+(?:do\s+you\s+(?:have|offer|sell|provide)|are\s+(?:there|available|offered)|exist))|(?:(?:do\s+you\s+have|is\s+there|are\s+there)\s+(?:any\s+)?(?:other\s+)?(?:plans?|tiers?|options?|subscriptions?))|(?:(?:what\s+are\s+)?(?:(?:all\s+)?(?:of\s+)?(?:your|the)\s+)(?:plans?|tiers?|subscriptions?|options?|packages?))|(?:(?:list|show\s+me|see|view)\s+(?:all\s+)?(?:of\s+)?(?:your|the)?\s*(?:plans?|tiers?|subscriptions?))|plans?|tiers?)${END}`, 'i'),
  // "can I buy a scan right now", "is checkout open", "are paid plans available" - whether it can be bought, not a request to buy
  buyNow: new RegExp(String.raw`^(?:(?:can|could)\s+(?:i|we)\s+(?:buy|purchase|order)\s+${ITEM}(?:\s+(?:right\s+now|now|today|at\s+the\s+moment|currently))?|(?:is|are)\s+(?:checkout|ordering|purchasing|buying|sales?|paid\s+plans?|paid\s+scans?|${ITEM})\s+(?:open|available|live|paused|working|enabled|on(?:line)?)(?:\s+(?:right\s+now|now|today|at\s+the\s+moment|currently))?)${END}`, 'i'),
  // "do you refund the full scan", "do you refund subscriptions", "is the forensic scan refundable"
  refundTier: new RegExp(String.raw`^(?:(?:do|does)\s+(?:you|gatetest)\s+refund\s+${ITEM}|(?:is|are)\s+${ITEM}\s+(?:non[- ]?)?refundable)${END}`, 'i'),
  // "is the MCP server free", "is the CLI free", "is the local MCP server open source", "is the full scan free", "is wordpress free"
  freeTool: new RegExp(String.raw`^(?:is|are)\s+(?:${TOOL_NAME}|${ITEM})\s+(?:completely\s+|totally\s+|really\s+|actually\s+)?(?:free(?:\s+to\s+use)?|free\s+and\s+open[- ]source|open[- ]source|mit(?:\s+licensed)?)${END}`, 'i'),
  // "what license is the CLI under"
  licence: new RegExp(String.raw`^what\s+(?:licen[cs]e|licen[cs]ing)\s+(?:is|does)\s+(?:${TOOL_NAME})\s+(?:under|use|have)${END}`, 'i'),
  // "what does the $29 scan do", "what is included in the $99 plan" (the amount is a tier's own price; default-deny.js reads it as that tier)
  amountTier: new RegExp(String.raw`^what\s+(?:(?:does|do)\s+the\s+${PRICE_AMOUNT}\s+${OFFER_NOUN}\s+(?:do|include|check|cover|offer)|(?:is|are)\s+(?:included|covered)\s+in\s+the\s+${PRICE_AMOUNT}\s+${OFFER_NOUN}|(?:do|will)\s+i\s+get\s+(?:with|from|in)\s+the\s+${PRICE_AMOUNT}\s+${OFFER_NOUN})${END}`, 'i'),
  // "what is the billing module"
  aboutCodeIs: new RegExp(String.raw`^what\s+(?:is|are)\s+(?:the\s+|gatetest'?s?\s+)?${CODE_TOPIC}(?:module|checker|check|scanner|detector)s?${END}`, 'i'),
  // "what does the billing module check", "does gatetest detect stripe charge bugs"

  aboutCode: new RegExp(String.raw`^(?:(?:what|how)\s+does\s+(?:the\s+|gatetest'?s?\s+)?${CODE_TOPIC}(?:(?:checker|scanner|detector)\s+)?(?:module|checker|check|scanner|detector)\s+(?:check|work|do|detect|find|scan)(?:\s+for)?|(?:does|can)\s+(?:gatetest|the\s+(?:cli|scanner|engine))\s+(?:detect|find|catch|check(?:\s+for)?|scan(?:\s+for)?|flag)\s+${CODE_TOPIC}(?:bugs?|issues?|errors?|vulnerabilities|problems?|code|integrations?|webhooks?|misconfigurations?))${END}`, 'i'),
});

/** The name of the answer-template the whole message matches, or null. */
function answerTemplate(message) {
  const m = String(message || '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’]/g, "'").trim();
  for (const [name, re] of Object.entries(ANSWER_TEMPLATES)) if (re.test(m)) return name;
  return null;
}

module.exports = { MONEY_LEXICONS: { EXTRA, WRONGED, SQUASH_STEMS, SKELETONS, FUZZY_STEMS }, CANCEL_NOT_MONEY, ANSWER_TEMPLATES, PRICE_AMOUNT, answerTemplate, extraSignal, wideSignal, unreadShape, foldMixedScript, despace, leetFold, AMOUNT };
