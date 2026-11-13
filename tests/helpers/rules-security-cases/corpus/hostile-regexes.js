'use strict';
// Patterns a hostile repository could carry. None of them may reach the JavaScript
// regex engine; each is either simulated correctly or "not verifiable".
const rep = (u, k) => u.repeat(k);
const evil = require('./evil-regexes');

module.exports = [
  ...evil,
  // chains of optional atoms and bounded repeats (the round-four bypass: 57 CPU seconds)
  `^${rep('.?', 57)}x$`, `^${rep('\\w?', 38)}x$`, `^${rep('\\w?', 20)}x$`, `^${rep('[\\w.]?', 27)}x$`,
  `^${rep('\\w{0,1}', 13)}x$`, `^${rep('\\w{0,16}', 14)}x$`, '^.*.*.*x$', '^[\\s\\S]*[\\s\\S]*[\\s\\S]*!$',
  '^\\w{0,64}\\w{0,64}\\w{0,64}x$', `^\\w*\\w*\\w*${rep('\\w{0,16}', 12)}x$`, '^(?:\\w|\\w|\\w|\\w)x$',
  '^\\p{L}*\\p{L}*\\p{L}*x$', `^${rep('a?', 30)}${rep('a', 30)}$`,
  // the JS class rules the old tokenizer mis-read: `[^]` is any character, `[]` is empty
  '^[^](?:.?){40}.{40}x]$', '^[^](\\w*\\w*)*(\\w*)*(\\w*)*x]$', '^[^](a+)+b]$', '^[](a+)+b$',
  '^[^](.*)*[^]x$', '^[](?:a?){40}a{40}$',
];
