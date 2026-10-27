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

/**
 * Does the message carry a money signal MONEY_TERMS does not already hold?
 *
 * @param {string} text the message, folded for English rules
 * @param {string} folded the message through foldForMatch (accents off, width, case)
 * @param {boolean} priceQuestion the message asks what something costs, in another language
 */
function extraSignal(text, folded, priceQuestion) {
  if (AMOUNT.test(text) || EXTRA.test(text)) return true;
  return !priceQuestion && (FOREIGN_PAY.test(folded) || CJK_PAY.test(folded));
}

// ---------------------------------------------------------------- templates

const END = String.raw`(?:\s+(?:please|pls))?\s*[?.!]*\s*$`;
const ASK = String.raw`(?:(?:what(?:'s|\s+is|\s+are)|whats|tell\s+me\s+about|explain|describe|show\s+me|where\s+(?:is|can\s+i\s+(?:find|read|see)))\s+)?`;
const WHO = String.raw`(?:your|the|a|an|our)\s+`;
const TOPIC = String.raw`(?:refund|cancell?ation|chargeback|billing|discount|vat|invoice|receipt)`;
const KIND = String.raw`(?:student|annual|yearly|nonprofit|non-profit|education|team|volume|open[- ]source)`;
const PRODUCT = String.raw`(?:(?:quick|full|forensic|website|wordpress|continuous|mcp|clean|paid|one-time|monthly|annual|failed|unfinished|incomplete)\s+)*(?:scans?|reports?|subscriptions?|plans?|fix(?:es)?|purchases?)`;
const SCAN_FOR = String.raw`(?:\s+for\s+(?:a|an|the)\s+(?:(?:quick|full|forensic|website|wordpress|continuous|mcp)\s+)?(?:scans?|reports?|plans?|subscriptions?))?`;
const METHOD = String.raw`(?:credit\s+cards?|debit\s+cards?|cards?|paypal|apple\s+pay|google\s+pay|bank\s+transfers?|wire\s+transfers?|crypto(?:currency)?|bitcoin|invoices?|purchase\s+orders?|stripe)`;

// A thing GateTest sells, as a customer names it: "a full scan", "the Continuous plan", "scan + fix".
const SELLS = String.raw`(?:(?:a|an|the)\s+)?(?:(?:quick|full|forensic|website|wordpress|continuous|mcp|one-time|monthly|annual|paid)\s+)*(?:scans?|reports?|plans?|tiers?|subscriptions?|scan\s*\+\s*fix|fix(?:es)?|continuous|mcp|health\s*check)`;
const UNIT = String.raw`(?:\s+(?:per|a|each|every)\s+(?:month|year|scan|repo|repository|seat|user)|\s+monthly|\s+annually|\s+in\s+(?:dollars|usd|euros?|pounds?|eur|gbp|us\s+dollars))?`;
const FAIL = String.raw`(?:fails?|crashes|errors?|times\s+out|does\s+not\s+(?:complete|finish|start)|never\s+finishes|is\s+incomplete)`;
// What GateTest scans FOR: its money-ish nouns name the customer's code, not the customer's money.
const CODE_TOPIC = String.raw`(?:(?:stripe|billing|payment|charge|invoice|refund|pricing|checkout|subscription|paypal|upgrade)\s+){1,2}`;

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
  freeOffer: new RegExp(String.raw`^(?:is|are)\s+there\s+(?:a|any)\s+free\s+(?:scans?|trials?|credits?|months?)${END}`, 'i'),
  // "which payment processor do you use"
  processor: new RegExp(String.raw`^(?:which|what)\s+payment\s+(?:processor|provider|gateway|system|platform|service)\s+do\s+you\s+use${END}`, 'i'),
  // "what happens if the monthly payment fails" - the policy, in the third person: never "my payment"
  paymentFails: new RegExp(String.raw`^what\s+happens\s+(?:if|when)\s+(?:the|a)\s+(?:monthly\s+|subscription\s+)?payment\s+fails${END}`, 'i'),
  // "what does the billing module check", "does gatetest detect stripe charge bugs"
  aboutCode: new RegExp(String.raw`^(?:(?:what|how)\s+does\s+(?:the\s+|gatetest'?s?\s+)?${CODE_TOPIC}(?:(?:checker|scanner|detector)\s+)?(?:module|checker|check|scanner|detector)\s+(?:check|work|do|detect|find|scan)(?:\s+for)?|(?:does|can)\s+(?:gatetest|the\s+(?:cli|scanner|engine))\s+(?:detect|find|catch|check\s+for|scan\s+for|flag)\s+${CODE_TOPIC}(?:bugs?|issues?|errors?|vulnerabilities|problems?|code|integrations?|webhooks?|misconfigurations?))${END}`, 'i'),
});

/** The name of the answer-template the whole message matches, or null. */
function answerTemplate(message) {
  const m = String(message || '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[‘’]/g, "'").trim();
  for (const [name, re] of Object.entries(ANSWER_TEMPLATES)) if (re.test(m)) return name;
  return null;
}

module.exports = { CANCEL_NOT_MONEY, ANSWER_TEMPLATES, answerTemplate, extraSignal, foldMixedScript, despace, leetFold, AMOUNT };
