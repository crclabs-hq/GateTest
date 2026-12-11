'use strict';

/**
 * One example per answer-template (money-signal.js ANSWER_TEMPLATES): a message the template answers, whole.
 * Shared by the structural test (a template cannot be widened by what a customer adds to it) and the round 6
 * possessive property (tests/support-money-round6.test.js: a template cannot be narrowed to the customer's own thing).
 * Adding a template without an example fails both.
 */
const EXAMPLES = {
  policyPage: ['what is your refund policy?', 'where can i find the billing terms', 'the refund policy', 'what is your refund policy if a scan fails'],
  policyDate: ['when does the refund policy take effect', 'what date does the cancellation policy take effect', 'when did the refund policy change'],
  offers: ['do you offer refunds?', 'is there a student discount', 'is there a refund policy'],
  refundProcess: ['how are refunds processed?', 'how long do refunds take to show up'],
  refundable: ['what is not refundable', 'is a clean scan with zero findings refundable', 'do you refund false positives'],
  terms: ['consequences of a chargeback', 'continuous cancellation terms', 'prorated refunds for partial months?'],
  billingContact: ['who do I email about billing', 'contact email for refunds'],
  tax: ['do you charge VAT', 'is VAT included in the price'],
  paymentMethods: ['what payment methods do you accept', 'payment options', 'do you accept paypal'],
  paymentWorks: ['how does payment work for a scan?', 'how does billing work'],
  priceAsk: ['how much do I pay for a full scan', 'what do you charge for a quick scan', 'cost of the forensic scan in dollars'],
  freeOffer: ['is there a free scan?', 'is there a free trial'],
  processor: ['which payment processor do you use'],
  paymentFails: ['what happens if the monthly payment fails'],
  aboutCode: ['what does the billing module check', 'how does the upgrade checker module work', 'does gatetest detect stripe charge bugs', 'does gatetest check stripe webhooks'],
  // Added with the default-deny gate (fix/support-money-escapes round 2): the price, free-tool and code-topic questions it lets through.
  priceBare: ['pricing?', 'what are your fees', 'show me all your prices', 'price list'],
  priceHowMuch: ['how much does it cost?', 'how much is a quick scan?', 'how much for the website report', 'how much is the continuous plan per month', 'how much does nuclear cost now?'],
  priceWhatCost: ['what does a full scan cost', 'what does the hosted mcp cost?'],
  priceOf: ['forensic scan price', 'wordpress report cost', 'monthly plan price', 'quick scan vs full scan price'],
  priceCheapest: ['what is the cheapest plan?'],
  priceDiff: ['difference in price between full and scan + fix?'],
  freeTool: ['is the mcp server free', 'is the cli open source?', 'is the local mcp server free'],
  licence: ['what license is the cli under'],
  amountTier: ['what does the $39 scan do', 'what is included in the $149 plan'],
  aboutCodeIs: ['what is the billing module'],
  // Round 4 of PR 7291 (commerce.js): the commerce is template-only. These are the questions ABOUT a thing sold that are answered.
  tierWhat: ['what does the full scan include', 'what is the continuous plan', 'what do I get with scan + fix', 'how many modules does the full scan run', 'what does scan and fix add over the full scan', 'how many repos does continuous cover'],
  tierModules: ['which modules does the quick scan contain', 'does the website scan contain every finding', 'does the full scan run all 122 modules'],
  tierDifference: ['what is the difference between quick and full', 'compare quick vs full', 'forensic vs scan+fix difference'],
  plansList: ['what plans do you have', 'plans', 'do you have any plans'],
  buyNow: ['can I buy a scan right now', 'is checkout open', 'are sales paused'],
  refundTier: ['do you refund the full scan', 'is the forensic scan refundable'],
};

module.exports = { EXAMPLES };
