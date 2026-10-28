'use strict';

/**
 * A seeded generator of money-ish messages for the default-deny property
 * test (tests/support-money-escapes-review2.test.js and
 * tests/support-default-deny.test.js): an amount (digits, number words,
 * currency codes and symbols, emoji) combined with a complaint verb and noise,
 * in five shapes. The same messages every run.
 */

function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const AMOUNTS = [
  // digits
  '29', '99', '199', '399', '49', '19', '29.00', '1,299', '$29', 'US$99', '$ 199', '$29.99', '€10', '£20', '¥500', '₹2000', '₩30000',
  // number words
  'twenty nine', 'twenty-nine', 'ninety nine', 'a hundred', 'one hundred and ninety nine', 'three ninety nine', 'forty-nine', 'nineteen',
  // currency codes
  '29 NZD', 'CAD 29', '29 CHF', 'kr 299', 'usd29', 'EUR 99', 'GBP20', '99 AUD', 'zł 99', '49 SEK', 'JPY 5000',
  // emoji
  '💰', '💸', '💳', '💵', '🤑', '99 💵',
];
const VERBS = [
  'I want back', 'give me back', 'return the', 'put it back on my card:', 'I lost my', 'you took my', 'I was charged', 'debited', 'I gave you', 'I never authorised',
  'you owe me', 'hand over the', 'I demand the', 'deducted', 'clawback of', 'reverse the', 'I paid', 'stolen', 'take off my statement:', 'where is my',
  'settle', 'I am out', 'you ripped me off for', 'chargd me', 'refnd my', 'my bank blocked', 'I will sue over', 'compensate me',
];
const NOISE = [
  '', ' please', ' right now', ' asap', ' thanks', ' this is unacceptable', ' for the quick scan', ' for the full scan', ' on my scan', ' about the website scan',
  ' what does the full scan include', ' what does the quick scan check', ' is the MCP server free', ' how long does a sign-in last', ' how do I turn off telemetry',
  ' how many modules does the full scan run', ' is the CLI open source',
];
const SHAPES = [
  (v, a, n) => `${v} ${a}${n}`,
  (v, a, n) => `${a} ${v}${n}`,
  (v, a, n) => `${n.trim()} ${v} ${a}`.trim(),
  (v, a, n) => `${v.toUpperCase()} ${a}${n}?`,
  (v, a, n) => `${n.trim()}, ${a} ${v}`.replace(/^, /, ''),
];

function generate(count, seed) {
  const next = rng(seed);
  const pick = (list) => list[Math.floor(next() * list.length)];
  const out = new Set();
  while (out.size < count) out.add(pick(SHAPES)(pick(VERBS), pick(AMOUNTS), pick(NOISE)).replace(/\s+/g, ' ').trim());
  return [...out];
}


module.exports = { generate, rng, AMOUNTS, VERBS, NOISE, SHAPES };
