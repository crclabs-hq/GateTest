'use strict';
// Catastrophic-backtracking and oversized patterns a hostile repository could carry
// (the adversarial reviewer's list, plus the 83-character one that hung the scanner
// for over 60 s). Admission must refuse every one without executing it.
const rep = (k, u) => u.repeat(k);

module.exports = [
  '^(a+)+$', '^(\\w+\\s?)*$', '^(.*)*x$', '^(.+)+x$', '^([\\w.\\/]+)+x$',
  '^(?:.?){40}.{40}x$', '^(?:a?){40}a{40}$', '^(?:\\w*\\.?){25}x$', '^(?:(?:\\w*)*\\.?)*x$',
  `^${rep(55, '.*')}x$`, `^${rep(40, '.*')}x$`, `^${rep(30, '.*')}x$`,
  `^${rep(25, '\\w*')}x$`, `^${rep(30, '\\w*')}x$`, `^${rep(40, '\\w*')}x$`,
  `^${rep(40, '[\\w.\\/]*')}x$`, `^${rep(55, '\\S*')}x$`, `^${rep(50, '[^x]*')}x$`,
  '^(?:\\w|\\w|\\w|\\w|\\w|\\w|\\w|\\w)*x$', '^(?:(?:\\w*)*)*x$', '^((((\\w*)*)*)*)*x$',
  '^(\\w*)*(\\w*)*(\\w*)*(\\w*)*(\\w*)*x$', '^(?:\\.?\\.?\\.?\\.?\\.?\\.?\\.?\\.?\\.?\\.?){10}x$',
  '^(?:\\/?\\w?){60}x$',
  '^(?:\\.|\\w|_|\\/)*(?:\\.|\\w|_|\\/)*(?:\\.|\\w|_|\\/)*(?:\\.|\\w|_|\\/)*x$',
  '^(?:\\w+\\.?)+x$', '^(?:[a-z_]+)*x$', '^(?:[a-z_]*)*x$', '^(\\w+_?)+x$',
  // the 83-character hang: forty adjacent `.*`
  `^${rep(40, '.*')}x$`,
  // other forbidden constructs
  '^(a)\\1$', '^(?=a)a$', '^(?!a)b$', '^(?<=a)b$', '^(?<n>a)\\k<n>$',
  `^${rep(70, 'a')}{1,70}$`, `^\\w{1,100}$`, '^\\w+\\w+\\w+\\w+$', `^${rep(130, 'a')}$`,
];
