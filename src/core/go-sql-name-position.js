'use strict';

/**
 * Is every verb of a `fmt.Sprintf(format, ...)` SQL format in NAME position
 * (a table, index or sequence name), not a value? A name-only format carries no
 * attacker-chosen value and is the warning-only shape `go:sql-sprintf-identifier`
 * (GT-F.263), so `security:go-sql-param-format` leaves it to that rule.
 *
 * One left-to-right scan of the format literal tracks the lexical state, so the
 * decision never rests on a substring: inside a single-quoted literal a verb is a
 * VALUE (`'%s.foo'`, `'%s'`), except the sequence argument of setval/nextval/
 * currval; inside a backtick or double-quoted identifier it is a name; outside
 * quotes it is a name after FROM/INTO/UPDATE/JOIN/TABLE/INDEX/SEQUENCE/REFERENCES
 * or as a qualifier (`%s.col`). `*` widths and `[n]` indexes are not provable.
 */

const NAME_KEYWORDS = new Set(['FROM', 'INTO', 'UPDATE', 'JOIN', 'TABLE', 'SEQUENCE', 'REFERENCES', 'INDEX']);
const SKIP_WORDS = new Set(['EXISTS', 'NOT', 'IF']);
const SEQ_FUNCS = new Set(['SETVAL', 'NEXTVAL', 'CURRVAL']);

const lastWord = (text) => {
  const words = text.trimEnd().split(' ');
  for (let k = words.length - 1; k >= 0; k -= 1) if (!SKIP_WORDS.has(words[k].toUpperCase())) return words[k].toUpperCase();
  return '';
};

// MySQL reads "..." as a string literal by default, so a double-quoted %s is a name only where the
// grammar needs one (after FROM/JOIN/INTO/UPDATE/TABLE/INDEX..., after `.`, or before `".col`);
// after `=`, LIKE, IN (, VALUES ( or anywhere else it is a value or ambiguous and is reported.
const dquoteIsName = (prefix, after) => prefix.endsWith('.') || after.startsWith('".') || NAME_KEYWORDS.has(lastWord(prefix));

/** Per-verb name-position flags for a format literal, or null when a verb cannot be matched by position. */
function verbNamePositions(format) {
  const flags = [];
  let state = 'normal';
  let quote = '';
  let outside = '';
  let litPrefix = '';
  let identPrefix = '';
  let litLen = 0;
  for (let i = 0; i < format.length; i += 1) {
    const c = format[i];
    if (c === '\\') { i += 1; continue; }
    if (c === '%') {
      let j = i + 1;
      while (j < format.length && '+-# 0123456789.'.includes(format[j])) j += 1;
      if (j >= format.length || format[j] === '*' || format[j] === '[') return null;
      if (format[j] === '%' && j === i + 1) { i = j; continue; }
      const after = format.slice(j + 1);
      let isName;
      if (state === 'literal') isName = litLen === 0 && litPrefix.endsWith('(') && SEQ_FUNCS.has(lastWord(litPrefix.slice(0, -1))) && after[0] === "'";
      else if (state === 'ident') isName = !(format[i - 1] === "'" && after[0] === "'") && (quote === '`' || dquoteIsName(identPrefix, after));
      else isName = NAME_KEYWORDS.has(lastWord(outside)) || (after[0] === '.' && after.length > 1 && after[1] !== ' ');
      flags.push(isName);
      if (state === 'literal') litLen += 1;
      if (state === 'normal') outside += 'V';
      i = j;
      continue;
    }
    if (state === 'normal') {
      if (c === "'") { state = 'literal'; litPrefix = outside; litLen = 0; }
      else if (c === '`' || c === '"') { state = 'ident'; quote = c; identPrefix = outside; }
      outside += state === 'normal' ? c : ' ';
    } else if (state === 'literal') {
      if (c === "'") { state = 'normal'; outside += 'Q '; } else litLen += 1;
    } else if (c === quote) { state = 'normal'; outside += 'Q '; } // a quoted name is a word: what follows it is a clause
  }
  return flags;
}

/** `open` is the index of the `(` after `Sprintf`; `split(start, end)` is the caller's top-level comma split. */
function sprintfNamesOnly(tokens, pairs, open, split) {
  const close = pairs[open];
  if (close <= open) return false;
  const first = split(open + 1, close)[0];
  if (!first) return false;
  let [a, b] = first;
  while (a < b && tokens[a].type === 'newline') a += 1;
  while (b > a && tokens[b - 1].type === 'newline') b -= 1;
  if (b - a !== 1 || tokens[a].type !== 'string') return false;
  const flags = verbNamePositions(tokens[a].value);
  return Boolean(flags) && flags.length > 0 && flags.every(Boolean);
}

/** The query argument tokens[a..b) is itself one `x.Sprintf(...)` call whose verbs are all names. */
function queryNamesOnly(tokens, pairs, a, b, split) {
  let s = a; let e = b;
  while (s < e && tokens[s].type === 'newline') s += 1;
  while (e > s && tokens[e - 1].type === 'newline') e -= 1;
  return e - s >= 6 && tokens[s + 1].value === '.' && tokens[s + 2].value === 'Sprintf' && tokens[s + 3].value === '(' && pairs[s + 3] === e - 1
    && sprintfNamesOnly(tokens, pairs, s + 3, split);
}

module.exports = { sprintfNamesOnly, queryNamesOnly, verbNamePositions };
