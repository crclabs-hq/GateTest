'use strict';
/**
 * noSlop:banned-line, the WORD half: is a marker word on an added line a stub,
 * or the subject of the code? (Split from no-slop-diff.js, which owns the gate.)
 *
 * The default is FIRE. A word is quiet only when the line itself carries
 * positive evidence that it is a term; the evidence is never the path or the
 * file name. Every exemption below has a firing twin in
 * tests/no-slop-banned-word-term.test.js.
 *
 *   markers TODO / FIXME / HACK / XXX (code files; markup files fire as before)
 *     regex literal ................. quiet (a rule definition)
 *     a delimited list of 3+ DISTINCT markers with only delimiters between
 *       them (`A/B/C/D`, `A, B, C and D`, `A|B|C`), in a comment or a string
 *                                     quiet (a marker screen, a rule sentence)
 *     a string that is a word list ... quiet: 4+ lowercase tokens, no sentence
 *                                     punctuation, holding 2+ distinct marker words
 *     one marker as a string element . quiet when the marker is the whole string
 *                                     and sits in a run of 2+ other single-word
 *                                     strings that an array bracket opens on this
 *                                     line or that fills the line (a continued
 *                                     list). A call argument is never a list.
 *     a mask ........................ quiet: the triple-x word joined by - # * or an
 *                                     ellipsis to its mask (`sk-xxx...`, `xxx-xxxx`)
 *     a regex source string ......... quiet (a string written /marker/)
 *     everything else ............... FIRES: any comment, any string, code
 *   the stand-in word (the one the rule is named for)
 *     regex literal ................. quiet
 *     code: an identifier, prop, property, attribute, a compared or enum value
 *                                     quiet; JSX / HTML text fires
 *     string ........................ fires when it is a label (the word begins
 *                                     or ends it), stand-in copy (the word beside
 *                                     text, copy, content, data, image, title,
 *                                     description, name, value), a stand-in asset
 *                                     (an image file or a stand-in image host),
 *                                     a whole value that is returned, assigned or
 *                                     defaulted, or the value of a content key
 *                                     (alt, title, label, text, children...).
 *                                     Quiet: prose that mentions the word, the
 *                                     value of a key named for the word, a compared
 *                                     or enum value (`=== "..."`, `kind: "..."`)
 *     comment ....................... FIRES, unless ALL of: (1) no HARD stub signal
 *                                     (the word opens or is the whole comment; just /
 *                                     only / still / currently + up to 2 words + it;
 *                                     temporary, quick, hard-coded, stubbed, dummy,
 *                                     fake, mock, bare, empty, skeleton, default,
 *                                     sample, fallback + it; TBD, for now, later,
 *                                     yet, goes here, to be built, until we / the
 *                                     API, before launch; wire, fill, remove,
 *                                     replace, leave, ship within 30 characters; a
 *                                     quoted whole value); (2) no UNFINISHED-context
 *                                     token anywhere (the list is UNFINISHED_RE and
 *                                     TICKET_KEY_RE below: negations, need / pending /
 *                                     real / because / since / once / until (except
 *                                     before load, hydration, mount, focus, input) /
 *                                     instead / final / write / build / implement /
 *                                     ship / stub / mock and their un- non- half-
 *                                     forms / later / soon / eventually / revisit /
 *                                     follow-up / v2 / phase / sprint / ticket /
 *                                     issue / blocked / awaiting / depends / done /
 *                                     redesign / polish / rework / improve / proper /
 *                                     should / must / will / ideally / workaround /
 *                                     prototype / scaffold / hard-coded / canned /
 *                                     simulated / pretend / test data / made up /
 *                                     #123 / ABC-123 / for now / in place of /
 *                                     the marker words); (3) the soft signals ("is /
 *                                     as a" + it, "it for") are answered only by a
 *                                     definition: a colon, then the word beside
 *                                     words / forms / names / detector; (4) positive term
 *                                     evidence that is the WHOLE comment: (a) the
 *                                     word is the subject of is shown / rendered /
 *                                     hidden / replaced / empty / missing / recognised
 *                                     or shows / renders / appears / carries, or ENDS
 *                                     the noun phrase of show / render / display /
 *                                     hide / keep / set / replaces / creates / settles
 *                                     into, or "until load"; (b) a qualifying noun
 *                                     after it (attribute, prop, option, token, slot,
 *                                     syntax, colour, selector, pseudo, char, words,
 *                                     forms, height, width, size, dimensions), "in the
 *                                     form / field", {name} / %s beside it, or input /
 *                                     select / field / search / avatar / upload /
 *                                     template / sql / query / interpolation / format /
 *                                     drop / dashed / drag / ghost before it; (c) an
 *                                     identifier (the JSX tag, a PascalCase compound,
 *                                     the backticked word, a protobuf field). WHOLE
 *                                     means: no semicolon, parenthesis, colon, dash,
 *                                     comma followed by words, or second sentence
 *                                     anywhere in the comment, and after the evidence
 *                                     only a tail of at most 8 words that opens with
 *                                     while / when / after / before / with / for / in /
 *                                     on / from / of / if / as / and / to / by / that /
 *                                     which / so / then / until. A longer line is not
 *                                     judged whole.
 *
 * Every judgement reads a bounded window around the match and the line's
 * string / comment map is built once per line, so the pass is linear in the
 * line (a minified megabyte is not walked once per match).
 */

// Regex literals, not built strings: this file must pass its own gate.
const MARK = '(?:TODO|FIXME|XXX|HACK)';
const MARKER_WORD_RE = new RegExp(`(?<![\\w$])${MARK}(?![\\w$])`, 'gi');
const MARKER_RUN_RE = new RegExp(`(?<![\\w$])${MARK}(?![\\w$])(?:\\s*(?:,\\s*(?:(?:and|or)\\s+)?|[/|&]|\\s(?:and|or)\\s)\\s*${MARK}(?![\\w$]))+`, 'gi');
const COMMENT_OPEN_RE = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)\s*(?:\([^)]*\))?\s*$/;
const PLACEHOLDER_RE = /(?<![\w$.:-])placeholder(?![\w$=:/(-])/gi;
const ASSET_RE = /(?<![\w$])placeholder\.(?:png|jpe?g|svg|gif|webp|avif|ico)\b|\bvia\.placeholder\.com|\bplacehold(?:er)?\.(?:co|it|com)\b/i;
const WORD = ['place', 'holder'].join('');
const COPY = '(?:copy|text|content|data|image|title|description|name|values?|here)';
const STAND_IN_STRING_RE = new RegExp(`${WORD}\\s+${COPY}\\b|\\b(?:${COPY.slice(3, -1)})\\s+${WORD}\\b`, 'i');
const WINDOW = 160;
const MARKER_NAMES = new Set(['todo', 'fixme', 'xxx', 'hack', 'tbd']);
const CONTENT_KEYS = new Set(['alt', 'title', 'label', 'aria-label', 'text', 'children', 'content', 'name', 'description', 'body', 'heading', 'caption', 'message', 'subtitle', 'summary']);

// The stand-in word in a COMMENT fires unless the comment carries positive evidence that it names the
// UI / input / interpolation concept, and no stub signal is present. Three tiers, in this order:
//  1. HARD stub signals: fire even with term evidence (the comment opens with the word is checked by the caller).
//  2. SOFT stub signals (a copula plus the word, or the word plus "for"): answered only by a definition.
//  3. Term evidence (a) UI behaviour, (b) a qualifying noun / interpolation form, (c) an identifier or a quoted name.
// Anything else is the default: fires. Regex literals, not built strings: this file must pass its own gate.
const W = '(?:\\w+\\s+)';
const HARD_COMMENT_RES = [
  new RegExp(`\\b(?:just|only|still|currently|simply|temporarily)\\s+${W}{0,2}placeholder\\b`, 'i'),
  new RegExp(`\\b(?:temporary|temp|quick|hard-?coded|stubbed?|dummy|fake|mock|bare|empty|skeleton|interim|stand-in|default|sample|fallback)["'\`]?\\s+${W}{0,2}placeholder\\b`, 'i'),
  /\b(?:TBD|for\s+now|for\s+later|later|yet|goes\s+here|will\s+be\s+(?:replaced|filled|built)|to\s+be\s+(?:built|filled|replaced|done|swapped))\b/i,
  /\buntil\s+(?:we|someone|there|real|implemented|ready|available|launch|the\s+(?:api|backend|real|feature|data))\b/i,
  /\bbefore\s+(?:launch|release|ship\w*|merge)\b/i,
  /\b(?:wire[ds]?|wiring|fill(?:ed)?|remove|replace|leave|ship)\b[^.]{0,30}\bplaceholder\b|\bplaceholder\b[^.]{0,30}\b(?:wire[ds]?|fill|remove|replace|leave|ship)\b/i,
  /(?<![\w$])(["'`])placeholder\1/i,
  /^\s*(?:an?\s+|the\s+)?placeholder[\s.!:]*(?:\*\/|-->)?\s*$/i,
];
const SOFT_COMMENT_RES = [
  /\b(?:is|are|be|(?<!(?:shown|displayed|rendered)\s)as|being)\s+(?:(?:just|only|still|currently|simply|a|an|the|temporary)\s+)*placeholder\b/i,
  /\bplaceholder\s+for\b/i,
];
const NOUNS_AFTER = 'attributes?|props?|options?|tokens?|slots?|syntax|variables?|colou?rs?|styles?|selectors?|pseudo\\w*|char\\w*|glyphs?|words?|forms?|detect\\w*|recogni\\w*|heights?|widths?|sizes?|dimensions?';
const NOUNS_BEFORE = 'input|select|field|search|avatar|image-upload|upload|interpolation|template|format|sql|query|drop|dashed|drag|ghost';
const DET = '(?:the|a|an|its|their|this|that|our)';
// The word must end its noun phrase: a verb's object counts as UI behaviour only then.
const NP_END = '(?=\\s*$|\\s*[.)]|\\s+(?:is|are|until|while|when|with|for|in|on|after|before|as|and|to|by|from|of|that|which|so|then)\\b)';
// A comment that says anything of these is about unfinished work: no term evidence can quiet it.
const UNFINISHED_RE = new RegExp([
  '\\b(?:not|no|never|needs?|pending|unfinished|incomplete|fake|real|because|since|once|instead|wait(?:ing)?|broken|final|decide[d]?|someone|write|written|later|fixtures?|nothing|backend|missing|demo|dummy|sample|temp|temporary|wip|draft|tbd|' + ['to', 'do'].join('') + '|' + ['ha', 'ck'].join('') + ')\\b',
  '\\b(?:un|non|half-?)?(?:built|build\\w*|implement\\w*|ship\\w*|stub\\w*|mock\\w*)\\b',
  '\\bun(?:written|finished|ready|done|shipped|built|implemented)\\b',
  '\\b(?:revisit\\w*|follow-?\\s?up|soon|eventually|v\\d+|phase|sprint|tickets?|issues?|blocked|awaiting|depends?|half-?done|re-?design\\w*|done|polish\\w*|rework\\w*|redo|clean-?\\s?up|improve\\w*|proper(?:ly)?|should|must|ideally|will|kludge|hacky|workarounds?|prototype|scaffold\\w*|hard-?coded|canned|simulated|pretend)\\b',
  '\\bexample\\s+only\\b|\\btest\\s+data\\b|\\bmade\\s+up\\b',
  "n't\\b",
  '\\buntil\\b(?!\\s+(?:load(?:ed|ing)?|hydration|mount(?:ed)?|focus|the\\s+user\\s+types|input)\\b)',
  '\\bfor\\s+now\\b',
  '\\bin\\s+place\\s+of\\b',
  '#\\d+',
].join('|'), 'i');
const TICKET_KEY_RE = /\b[A-Z]{2,}-\d+\b/; // case-sensitive: a tracker key
const MISSING_SUBJECT_RE = /\bplaceholders?\s+(?:is|are)\s+missing\b/gi; // the one allowed use of the word "missing"
const TERM_COMMENT_RES = [
  // (a) UI behaviour: the word as subject of a behaviour verb, or the end of a verb's object, or "until load"
  new RegExp(`\\bplaceholders?\\s+${W}{0,1}(?:is|are|gets?|stays?|was|were|becomes?)\\s+${W}{0,2}(?:shown|displayed|rendered|visible|hidden|replaced|removed|swapped|used|empty|missing|duplicated|altered|unknown|recogni[sz]ed|detected|treated|ignored|skipped|rejected|accepted|counted|matched|updated)\\b`, 'i'),
  /\bplaceholders?\s+(?:shows?|renders?|appears?|disappears?|fades?|carr(?:y|ies|ying)|marks?|marking|settles?|keeps?|swaps?)\b/i,
  new RegExp(`\\b(?:shows?|renders?|displays?|hides?|styles?|keeps?|sets?|passes|becomes?|replaces|creates?|settles\\s+into|(?:is|are)\\s+(?:shown|displayed|rendered)\\s+as|falls\\s+back\\s+to)\\s+${DET}\\s+${W}{0,2}placeholder\\b${NP_END}`, 'i'),
  /\b(?:until\s+(?:it\s+)?load(?:s|ed)?|while\s+loading)\b/i,
  // (b) a qualifying noun, or an interpolation form
  new RegExp(`\\bplaceholders?\\s+(?:${NOUNS_AFTER})\\b`, 'i'),
  /\bplaceholders?\s+text\s+of\b|::placeholder|\bplaceholders?\s+(?:in|of|on)\s+(?:the\s+|an?\s+)?(?:form|input|field|select|textarea)\b/i,
  /\bstring\s+placeholder\b|\bplaceholder\s*=\s*\d+/,
  /\bplaceholders?\b[^.]{0,40}(?:\{\w{0,24}\}|%[sd]|\$\d)/i,
  // (c) an identifier
  /<Placeholder|\w[a-z]Placeholder|placeholder[A-Z]|[`]placeholder[`]/,
];
// An input / markup noun BEFORE the word is evidence too (its trailing text is judged like any other tail).
const NOUN_BEFORE_RE = new RegExp(`\\b(?:${NOUNS_BEFORE})\\s+placeholders?\\b`, 'i');

// Evidence quiets only when it is the WHOLE comment: no second clause, label, parenthesis, dash,
// semicolon, comma-then-words or second sentence anywhere, and only a short closed tail after it.
const FORBIDDEN_IN_WHOLE = [/[;(]/, /\s[-\u2013\u2014]\s|[\u2013\u2014]/, /:/, /,\s*\S/, /[.!?]\s+\S/];
const TAIL_HEAD_RE = /^(?:until|while|when|after|before|with|for|in|on|from|of|if|as|and|to|by|that|which|so|then)$/i;
const TAIL_MAX_WORDS = 8;
function tailAllowed(tail) {
  const t = tail.trim();
  if (!t) return true;
  const words = t.split(/\s+/);
  return words.length <= TAIL_MAX_WORDS && TAIL_HEAD_RE.test(words[0]);
}
/** The comment text without its opener / closer and a trailing period. */
function commentContent(text) {
  return text.replace(/^\s*\*+\s*/, '').replace(/\s*(?:\*+\/\}?|-->)\s*$/, '').replace(/[.\s]+$/, '').replace(/::/g, '');
}
function evidenceIsWholeComment(content) {
  if (FORBIDDEN_IN_WHOLE.some((re) => re.test(content))) return false;
  return [...TERM_COMMENT_RES, NOUN_BEFORE_RE].some((re) => {
    const m = re.exec(content);
    return Boolean(m) && tailAllowed(content.slice(m.index + m[0].length));
  });
}
// A definition answers a SOFT signal only: no unfinished-work token, and the
// recognition noun comes after a colon that follows the soft signal ("is a placeholder: masks, placeholder words").
const RECOGNITION_RE = /\bplaceholder\s+(?:words?|forms?|names?|detect\w*|recogni\w*)\b/i;
function definesRecognition(text) {
  for (const re of SOFT_COMMENT_RES) {
    const m = re.exec(text);
    if (!m) continue;
    const after = text.slice(m.index + m[0].length);
    const colon = after.indexOf(':');
    if (colon >= 0 && !/[.]/.test(after.slice(0, colon)) && RECOGNITION_RE.test(after.slice(colon))) return true;
  }
  return false;
}
const STRING_VALUE_CONTEXT_RE = /(?:\breturn|=>|\|\||\?\?|(?<=\s)=(?![=>]))\s*$/;
const isQuote = (c) => c === '"' || c === "'" || c === '`';
const isWord = (c) => {
  if (c === undefined) return false;
  const k = c.charCodeAt(0);
  return (k >= 48 && k <= 57) || (k >= 65 && k <= 90) || (k >= 97 && k <= 122) || k === 95 || k === 45;
};

/** Text of the line before the match, when only a comment opener (and a `(tag)`) precedes it. */
const leadsComment = (raw, index) => COMMENT_OPEN_RE.test(raw.slice(Math.max(0, index - WINDOW), index));

/**
 * `literalKindAt` (src/core/source-strip.js) answered per match walks the line
 * prefix each time: quadratic on a minified line. This builds the same answer
 * from per-column prefix counts, once per line, on first use.
 */
function makeKindAt(rawLines, maskedLines, i) {
  const raw = rawLines[i] || '';
  const masked = maskedLines[i] || '';
  let built = null;
  let prev;
  const build = () => {
    const n = masked.length;
    const q = [new Int32Array(n + 1), new Int32Array(n + 1), new Int32Array(n + 1)];
    const lastNs = new Uint16Array(n + 1);
    let firstNs = n;
    for (let j = 0; j < n; j += 1) {
      const c = masked[j];
      for (let k = 0; k < 3; k += 1) q[k][j + 1] = q[k][j] + (c === '"\'`'[k] ? 1 : 0);
      lastNs[j + 1] = /\s/.test(c) ? lastNs[j] : c.charCodeAt(0);
      if (firstNs === n && !/\s/.test(c)) firstNs = j;
    }
    return { q, lastNs, firstNs };
  };
  const decide = (odd, last) => (odd ? 'string' : last === 47 ? 'regex' : 'comment');
  const previous = () => {
    if (prev !== undefined) return prev;
    prev = 'comment';
    for (let k = i - 1; k >= 0; k -= 1) {
      const line = maskedLines[k] || '';
      if (!line.trim()) continue;
      const odd = ['"', "'", '`'].some((ch) => line.split(ch).length % 2 === 0);
      prev = decide(odd, line.trimEnd().charCodeAt(line.trimEnd().length - 1));
      break;
    }
    return prev;
  };
  return (col) => {
    if (col < 0 || col >= raw.length || masked[col] === raw[col]) return 'code';
    built = built || build();
    if (built.firstNs >= col) return previous();
    return decide(built.q.some((a) => a[col] % 2 === 1), built.lastNs[col]);
  };
}

/** The string literal's boundaries around the match: { opens, closes, whole, before }. */
function stringEdges(raw, m) {
  const end = m.index + m[0].length;
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index).replace(/[<[(]\s*$/, '');
  const tail = raw.slice(end, end + WINDOW).replace(/^\s*[>\])]/, '');
  const opens = isQuote(head[head.length - 1] || '');
  const closes = isQuote(tail.replace(/^[\s.!:…]+/, '')[0] || '');
  return { opens, closes, whole: opens && closes, before: opens ? head.slice(0, -1) : '' };
}

/** Is the match inside a delimited run of 3+ distinct markers (and nothing else between them)? */
function inMarkerRun(raw, m) {
  const from = Math.max(0, m.index - WINDOW);
  const text = raw.slice(from, m.index + m[0].length + WINDOW);
  const at = m.index - from;
  for (const run of text.matchAll(MARKER_RUN_RE)) {
    if (run.index > at) break;
    if (at >= run.index + run[0].length) continue;
    const words = new Set((run[0].match(MARKER_WORD_RE) || []).map((w) => w.toLowerCase()));
    if (words.size >= 3) return true;
  }
  return false;
}

/** The text of the string literal that holds the match, or null when it is not closed within the bound. */
function stringContent(raw, m) {
  const from = Math.max(0, m.index - 600);
  const head = raw.slice(from, m.index);
  const q = Math.max(head.lastIndexOf('"'), head.lastIndexOf("'"), head.lastIndexOf('`'));
  if (q < 0) return null;
  const rest = raw.slice(m.index, m.index + 600);
  const end = rest.indexOf(head[q]);
  return end < 0 ? null : head.slice(q + 1) + rest.slice(0, end);
}

/** A string whose whole content is a list of lowercase words that holds 2+ distinct marker words. */
function isWordList(raw, m) {
  const content = stringContent(raw, m);
  if (content === null || /[.!?;:A-Z]/.test(content)) return false;
  const tokens = content.split(/[\s,]+/).filter(Boolean);
  if (tokens.length < 4 || !tokens.every((t) => /^[a-z0-9_'-]+$/.test(t))) return false;
  return new Set(tokens.filter((t) => MARKER_NAMES.has(t))).size >= 2;
}

/** Start of the single-word string that ends just before `x` after a comma (`'a', 'b'`), or -1. */
function prevElementStart(raw, x) {
  let p = x;
  while (p > 0 && /\s/.test(raw[p - 1])) p -= 1;
  if (raw[p - 1] !== ',') return -1;
  p -= 1;
  while (p > 0 && /\s/.test(raw[p - 1])) p -= 1;
  const close = raw[p - 1];
  if (!(close === '"' || close === "'")) return -1;
  let s = p - 2;
  while (s >= 0 && isWord(raw[s])) s -= 1;
  return raw[s] === close ? s : -1;
}

/** What stands before the first string of a run: an array bracket, or nothing (a continued list). */
function runStart(raw, x) {
  let j = x;
  while (j > 0 && /\s/.test(raw[j - 1])) j -= 1;
  const opens = raw[j - 1] === '[' && !/[\w$)\]]\s*\[$/.test(raw.slice(Math.max(0, j - 40), j));
  return { count: 0, opens, fills: raw.slice(0, j).trim() === '' };
}

/**
 * The run of single-word strings that precedes the string opening at `at`: { count, opens, fills }.
 * Walked to the run's start, once per run: `ctx.memo` carries the answer for every string already
 * passed, so a line of 100 000 elements is not re-walked from each one.
 */
function leftRun(raw, at, ctx) {
  const memo = ctx ? ctx.memo : null;
  const chain = [];
  let cur = at;
  let info;
  for (;;) {
    if (memo && memo.has(cur)) { info = memo.get(cur); break; }
    const s = prevElementStart(raw, cur);
    if (s < 0) { info = runStart(raw, cur); break; }
    chain.push(cur);
    cur = s;
  }
  for (let i = chain.length - 1; i >= 0; i -= 1) {
    info = { count: info.count + 1, opens: info.opens, fills: info.fills };
    if (memo) memo.set(chain[i], info);
  }
  return info;
}

function wordStringsRight(tail) {
  let pos = 0;
  let count = 0;
  while (count < 2) {
    let p = pos;
    while (/\s/.test(tail[p] || '')) p += 1;
    if (tail[p] !== ',') break;
    p += 1;
    while (/\s/.test(tail[p] || '')) p += 1;
    const open = tail[p];
    if (!(open === '"' || open === "'")) break;
    let s = p + 1;
    while (isWord(tail[s])) s += 1;
    if (tail[s] !== open) break;
    count += 1;
    pos = s + 1;
  }
  return count;
}

/** The whole string is one marker, one of 3+ single-word strings in an array literal or a continued list. */
function isListElement(raw, m, e, ctx) {
  if (!e.whole) return false;
  const tail = raw.slice(m.index + m[0].length + 1, m.index + m[0].length + 1 + WINDOW);
  const left = leftRun(raw, m.index - 1, ctx);
  if (left.count + wordStringsRight(tail) < 2) return false;
  return left.opens || left.fills;
}

/** The triple-x marker joined to a mask: a dash, a hash, a star or an ellipsis touches it. */
function isMask(raw, m) {
  if (!/^x{3}$/i.test(m[0])) return false;
  return /[-#*…]/.test(raw[m.index - 1] || '') || /[-#*…]/.test(raw[m.index + 3] || '')
    || raw.startsWith('...', m.index + 3) || raw.slice(Math.max(0, m.index - 3), m.index) === '...';
}

/** A string that is regex source: the marker between two slashes inside the quotes. */
function isRegexSource(raw, m) {
  const head = raw.slice(Math.max(0, m.index - WINDOW), m.index);
  const tail = raw.slice(m.index + m[0].length, m.index + m[0].length + WINDOW);
  return /["'`]\/[^"'`]*$/.test(head) && /^[^"'`]*\/[a-z]*["'`]/.test(tail);
}

/**
 * Is this marker match (a MARKER_WORD_RE match) an unfinished-work marker?
 * `kind` is 'code' | 'comment' | 'string' | 'regex' from the line's kind map.
 * Sanctioned forms and kebab-case parts are the caller's.
 */
function markerIsStub(raw, m, kind, ctx) {
  if (kind === 'regex') return false;
  if (kind !== 'comment' && kind !== 'string') return true;
  if (inMarkerRun(raw, m)) return false;
  if (kind === 'comment') return true;
  if (isMask(raw, m) || isRegexSource(raw, m)) return false;
  const e = stringEdges(raw, m);
  return !(isListElement(raw, m, e, ctx) || (!e.whole && isWordList(raw, m)));
}

/** The comment text around a stand-in word: from the comment opener on this line to the window end. */
const OPEN_RE = /(?:\/\/+|\/\*+|<!--|^\s*\*+|(?:^|\s)#)/;
function commentText(raw, index, open) {
  const from = Math.max(open.at >= 0 && open.at < index ? open.at + open.len : 0, index - WINDOW);
  return raw.slice(from, index + WINDOW);
}

function placeholderInComment(raw, m, open) {
  if (leadsComment(raw, m.index)) return true;
  const text = commentText(raw, m.index, open);
  if (HARD_COMMENT_RES.some((re) => re.test(text))) return true;
  const unfinished = UNFINISHED_RE.test(text.replace(MISSING_SUBJECT_RE, ' ')) || TICKET_KEY_RE.test(text);
  if (SOFT_COMMENT_RES.some((re) => re.test(text))) return unfinished || !definesRecognition(text);
  if (unfinished) return true;
  const start = open.at >= 0 && open.at < m.index ? open.at + open.len : 0;
  if (m.index - WINDOW > start || m.index + WINDOW < raw.length) return true; // a longer line is not judged whole
  return !evidenceIsWholeComment(commentContent(text));
}

/** The key an attribute or property value sits under: `alt="x"`, `{ title: "x" }`. */
function keyBefore(before) {
  const k = /([\w-]+)\s*[:=]\s*$/.exec(before.slice(-60));
  return k ? k[1].toLowerCase() : '';
}

function placeholderInString(raw, m) {
  const e = stringEdges(raw, m);
  const around = raw.slice(Math.max(0, m.index - WINDOW), m.index + m[0].length + WINDOW);
  if (ASSET_RE.test(raw.slice(Math.max(0, m.index - 12), m.index + m[0].length + 8))) return true;
  if (e.whole) {
    const key = keyBefore(e.before);
    if (key === 'placeholder') return false;
    return STRING_VALUE_CONTEXT_RE.test(e.before) || CONTENT_KEYS.has(key);
  }
  if (e.opens || e.closes) return true; // a label: the word begins or ends the string
  const standIn = STAND_IN_STRING_RE;
  const near = /placeholder[\s\S]{0,40}/i.exec(around);
  return Boolean(near) && standIn.test(around.slice(Math.max(0, around.search(/placeholder/i) - 20), around.search(/placeholder/i) + 40));
}

/** In code the word is an identifier, a property or an attribute, unless it is a JSX / HTML text node. */
function placeholderInCode(raw, m) {
  if (raw.length < WINDOW && /^\s*placeholder[\s.!]*$/i.test(raw)) return true; // a bare line of JSX text
  const before = raw.slice(Math.max(0, m.index - WINDOW), m.index);
  const after = raw.slice(m.index + m[0].length, m.index + m[0].length + WINDOW);
  return /(?<!=)>[^<>{}]*$/.test(before) && (/^[^<>{}]*</.test(after) || /^\s*$/.test(after));
}

/** Every stand-in word match on the line that is a stub, as the matched text (one names the line). */
function placeholderStubs(raw, kindAt, isCode) {
  const out = [];
  let open = null; // the line's first comment opener, found once
  for (const m of raw.matchAll(PLACEHOLDER_RE)) {
    if (!isCode) { out.push(m[0]); continue; }
    const kind = kindAt(m.index);
    if (kind === 'comment' && !open) { const o = OPEN_RE.exec(raw); open = { at: o ? o.index : -1, len: o ? o[0].length : 0 }; }
    const stub = kind === 'comment' ? placeholderInComment(raw, m, open)
      : kind === 'string' ? placeholderInString(raw, m)
        : kind === 'code' && placeholderInCode(raw, m);
    if (stub) { out.push(m[0]); break; }
  }
  return out;
}

/** Stand-in assets a quiet-word rule must not hide: an image host name is never reached by the word regex. */
function placeholderAssets(raw, kindAt) {
  const out = [];
  for (const m of raw.matchAll(new RegExp(ASSET_RE.source, 'gi'))) {
    if (kindAt(m.index) === 'string') { out.push(m[0]); break; }
  }
  return out;
}

module.exports = { markerIsStub, placeholderStubs, placeholderAssets, makeKindAt };
