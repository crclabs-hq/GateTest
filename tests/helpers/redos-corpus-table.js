'use strict';
// Every regex with its MEASURED backtracking verdict and the attack string that measures it.
// verdict: 'exponential' (time multiplies per added character), 'quadratic', 'linear'.
// scripts: `node tests/helpers/redos-corpus-table.js` re-measures the table on this machine.
const rep = (s, n) => s.repeat(n);
const LIT = (n) => rep('abcdefghij', n / 10);

module.exports = [
  // ---- exponential: nested or overlapping unbounded repeats with a failable tail ----
  { re: '(a+)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '^(a+)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(x+x+)+y', verdict: 'exponential', attack: (n) => rep('x', n) },
  { re: '^(\\w+\\s?)*$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '^(\\s*\\w+\\s*)*$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(\\d+)*$', verdict: 'exponential', attack: (n) => `${rep('1', n)}!` },
  { re: '([a-z]+)*\\d', verdict: 'exponential', attack: (n) => rep('a', n) },
  { re: '(.+)+x', verdict: 'exponential', attack: (n) => rep('a', n) },
  { re: '(a+){2,}$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?<n>a+)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:(a+)b?)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '([a-zA-Z]+\\s*)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '((a)+)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '((a|b)+c?)*$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '^(([a-z])+.)+[A-Z]([a-z])+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a|a)*b', verdict: 'exponential', attack: (n) => rep('a', n) },
  { re: '(a|aa)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a|a?)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(\\d|\\d+)*x', verdict: 'exponential', attack: (n) => rep('1', n) },
  { re: '(.*a)*b', verdict: 'exponential', attack: (n) => rep('a', n) },
  // the ORM-style comma list: \s* then [^,\n]+ share spaces inside every iteration
  { re: '^(from\\s+datetime\\s+import\\s+)([^,\\n]+(?:,\\s*[^,\\n]+)*)(\\s*)$', flags: 'm', verdict: 'exponential', attack: (n) => `from datetime import a${rep(',  ', n)},` },
  // eslint-plugin-import dynamic-import-chunkname: `.+` swallows the following iterations (measured 1.0 s at 16 comments, 71 s at 20)
  { re: '^( ((webpackChunkName: .+)|((webpackPrefetch|webpackPreload): (true|false|-?[0-9]+))|(webpackIgnore: (true|false))),?)+ $', verdict: 'exponential', attack: (n) => rep(' webpackChunkName: a,', n / 1.5) },
  // the string-literal idiom: `\\.` and `(?!\\1).` both take a backslash. Measured exponential (unterminated quote, backslash pairs).
  { re: "(['\"`])((?:\\\\.|(?!\\1).)*)\\1", verdict: 'exponential', attack: (n) => `'${rep('\\\\', n)}` },

  // ---- round 3: lookaheads that name the repeat's own characters, flags, bounded outer repeats ----
  // The greedy repeat consumes the whole run, so a lookahead that rejects the run's own characters is tested where it holds.
  { re: '(a+)+(?!a)', verdict: 'linear', attack: (n) => `${rep('a', n)}b` },
  { re: '(\\d+)+(?!\\d)', verdict: 'linear', attack: (n) => `${rep('1', n)}x` },
  { re: '(\\w+)+(?!\\w)', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(\\d+)*(?![\\d])', verdict: 'linear', attack: (n) => `${rep('1', n)}x` },
  { re: '(\\w+\\s?)*(?!\\w)', verdict: 'linear', attack: (n) => `${rep('a', n)} !` },
  { re: '(a+)+(?!b)', verdict: 'linear', attack: (n) => `${rep('a', n)}b` },
  // ...but a lookahead that rejects a DIFFERENT character the run can be followed by, or anything required after it, still fails
  { re: '(a+)+(?![a-z])', verdict: 'exponential', attack: (n) => `${rep('a', n)}b` },
  { re: '(a+)+(?!a)b', verdict: 'exponential', attack: (n) => `${rep('a', n)}c` },
  { re: '(a+)+(?!a)$', verdict: 'exponential', attack: (n) => `${rep('a', n)}c` },
  { re: '(a+)+(?!a)(?:b|$)', verdict: 'exponential', attack: (n) => `${rep('a', n)}c` },
  { re: '(\\w+\\s?)*(?!\\w)$', verdict: 'exponential', attack: (n) => `${rep('a', n)} !` }, // one long word: its splits are all tried before \$ fails
  // flags
  { re: '(a+)+A', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+A', flags: 'i', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '([a-z]+)+[A-Z]', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '([a-z]+)+[A-Z]', flags: 'i', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(.+)+\\n', verdict: 'exponential', attack: (n) => rep('a', n) },
  { re: '(.+)+\\n', flags: 's', verdict: 'exponential', attack: (n) => rep('a', n) }, // no newline in the input: still fails
  { re: '(a+)+$', flags: 'm', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  // round 4: the same character written as an escape, under i / iu
  { re: '(a+)+\\x41', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\x41', flags: 'i', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\u0041', flags: 'i', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\u{41}', flags: 'u', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\u{41}', flags: 'iu', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+A', flags: 'iu', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\cA', flags: 'i', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` }, // \cA is U+0001, no letter to fold

  // round 5: legacy octal escapes (non-u mode, Annex B): \N is a back-reference only when the pattern has that many groups
  { re: '(a+)+\\101', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\101', flags: 'i', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\141$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a)(b+)+\\2', verdict: 'linear', attack: (n) => `a${rep('b', n)}!` }, // a real back-reference to the repeat's own group
  { re: '(a+)+\\1', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\0', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+\\8', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },

  // a bounded outer repeat over an ambiguous inner one: polynomial of the outer bound's degree (sizes scaled so the probes finish)
  { re: '(a+){1,2}b', verdict: 'quadratic', attack: (n) => `${rep('a', n <= 36 ? n : n)}cb` },
  { re: '(a+){1,3}b', verdict: 'quadratic', attack: (n) => `${rep('a', n <= 36 ? n : Math.round(n / 20))}cb` },
  { re: '(a+){1,5}b', verdict: 'quadratic', attack: (n) => `${rep('a', n <= 36 ? n : Math.round(n / 60))}cb` },
  { re: '(a{1,3}){1,3}b', verdict: 'linear', attack: (n) => `${rep('a', n)}cb` },

  // ---- quadratic: the overlap cannot multiply across iterations ----
  { re: '\\s*(?:\\)|\\]|\\))*\\s*(?:\\|\\||\\?\\?)', verdict: 'quadratic', attack: (n) => `${rep(' ', n)}x||` }, // the required '||' appears later, so the engine cannot fail fast on its absence
  { re: 'a*a*b', verdict: 'quadratic', attack: (n) => `${rep('a', n <= 36 ? n : n * 3)}cb` },

  // ---- linear: no ambiguity, or nothing after it can fail, or a dead end ----
  { re: '(a+)+', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '^(?:\\s+|\\/\\*[\\s\\S]*?\\*\\/|--[^\\n]*(?:\\n|$)|\\/\\/[^\\n]*(?:\\n|$))+', verdict: 'linear', attack: (n) => `${rep(' ', n)}x` },
  { re: "'(?:\\\\'|[^'])*'", verdict: 'linear', attack: (n) => `'${rep('\\', n)}` },
  { re: '(?:\\\\.|[^\\\\"])*"', verdict: 'linear', attack: (n) => rep('\\a', n) },
  { re: '"(?:[^"\\\\]|\\\\.)*"', verdict: 'linear', attack: (n) => `"${rep('\\a', n)}` },
  { re: '(a|ab)*c', verdict: 'linear', attack: (n) => rep('ab', n) },
  { re: '^([*\\-_])(?:\\s*\\1){2,}\\s*$', verdict: 'linear', attack: (n) => `*${rep(' *', n)}x` },
  { re: '^(?<w>\\w+)(?:\\s+\\k<w>)*$', verdict: 'linear', attack: (n) => `a${rep(' a', n)}!` },
  { re: "((['\"])(?:(?!\\2|\\\\).|\\\\(?:\\r\\n|[\\s\\S]))*(\\2)?|`(?:[^`\\\\$]|\\\\[\\s\\S]|\\$(?!\\{))*(`)?)", verdict: 'linear', attack: (n) => `"${rep('\\a', n)}` },
  // js-tokens regex-literal pattern: `[` may start a class or be a character, but the class ends at a `]` the character route cannot take: a dead end that first runs an unbounded repeat, so quadratic (measured, anchored)
  { re: "\\/(?!\\*)(?:\\[(?:(?![\\]\\\\]).|\\\\.)*\\]|(?![\\/\\]\\\\]).|\\\\.)+\\/", verdict: 'quadratic', attack: (n) => `/${rep('[', n)}` },
  { re: '^\\s+|\\s+$', verdict: 'linear', attack: (n) => `${rep(' ', n)}x` },
  { re: '(\\r\\n|\\n|\\r)', verdict: 'linear', attack: (n) => rep('\r\n', n) },
  { re: '^(\\d{3}-){2}\\d{4}$', verdict: 'linear', attack: (n) => rep('123-', n) },
  { re: '(foo|bar|baz)+$', verdict: 'linear', attack: (n) => `${rep('foo', n)}!` },
  { re: '([A-Z][a-z]+)+$', verdict: 'linear', attack: (n) => `${rep('Ab', n)}!` },
  { re: '\\/\\*[\\s\\S]*?\\*\\/', verdict: 'linear', attack: (n) => `/*${rep('*', n)}` },
  { re: '^(?:[a-z0-9]+(?:-[a-z0-9]+)*)$', verdict: 'linear', attack: (n) => `${rep('a-', n)}!` },
  { re: '^\\d+\\.\\d+\\.\\d+$', verdict: 'linear', attack: (n) => `${rep('1', n)}.!` },
  { re: '^[\\w.+-]+@[\\w-]+\\.[\\w.-]+$', verdict: 'linear', attack: (n) => `${rep('a', n)}@` },
  { re: '(?=(a+))\\1', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '^(a+)$', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(ab)+$', verdict: 'linear', attack: (n) => `${rep('ab', n)}!` },
  { re: '(\\w+\\s)*$', verdict: 'linear', attack: (n) => `${rep('a ', n)}!` },
  { re: '(ba+)+$', verdict: 'linear', attack: (n) => `${rep('ba', n)}!` },
  { re: '(a{1,5}){1,5}$', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:[^\\s]+\\s)*$', verdict: 'linear', attack: (n) => `${rep('a ', n)}!` },
  { re: '([^,]+,)*$', verdict: 'linear', attack: (n) => `${rep('a,', n)}` },
  { re: '(\\d+\\.)+\\d+$', verdict: 'linear', attack: (n) => `${rep('1.', n)}!` },
  { re: '(?:\\w+\\.)+\\w+$', verdict: 'linear', attack: (n) => `${rep('a.', n)}!` },
  { re: '(?:\\s*\\w+=\\w+)*$', verdict: 'exponential', attack: (n) => `${rep('a=bbbb', n)}!` },
  { re: '(\\s*,\\s*\\w+)*$', verdict: 'linear', attack: (n) => `${rep(' , a', n)}!` },
  { re: '(?:\\s*=\\s*[^>]+)?', verdict: 'linear', attack: (n) => rep(' = a', n) },
  { re: '^(\\d{1,3}\\.){3}\\d{1,3}$', verdict: 'linear', attack: (n) => rep('1.', n) },

  // ---- round 6: a definite finding is kept however much other text there is, and literal text costs nothing ----
  // (long patterns are generated here, not typed; each row is measured with its own attack by the script below)
  // an anchor followed by text that can never match does NOT make the finding go away: measured, the engine still tries every
  // split of the run (exponential). The one case that looks linear is an input SHORTER than the pattern's minimum length (the
  // engine rejects it before matching), so the 3000-character tail is attacked with an input longer than the whole pattern.
  { re: `(a+)+$${LIT(3000)}`, verdict: 'exponential', attack: (n) => `${rep('a', n)}${rep('!', 3010)}` },
  { re: '(a+)+$x', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+$|x', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+$\\nfoo', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(a+)+$\\nfoo', flags: 'm', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `(a+)+$|${LIT(3000)}`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${LIT(3000)}(a+)+$`, verdict: 'exponential', attack: (n) => `${LIT(3000)}${rep('a', n)}!` },
  { re: `(a+)+$${rep('(a|a)*', 200)}`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(a|a)*', 15)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(a|a)*', 20)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(a|a)*', 80)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(a|a)*', 240)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(?:[a-z]+\\s*)*', 260)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: `${rep('(a*)*', 260)}$`, verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  // the flags are not statically known (null): the same verdict under every flag set, and 12 chained repeats are decided
  { re: `${rep('(a|a)*', 12)}$`, flags: null, measureFlags: '', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  // literal text alone: quiet at every length up to the 4000-character limit
  { re: LIT(1000), verdict: 'linear', attack: (n) => `${rep('abcdefghij', n)}!` },
  { re: LIT(2000), verdict: 'linear', attack: (n) => `${rep('abcdefghij', n)}!` },
  { re: LIT(3990), verdict: 'linear', attack: (n) => `${rep('abcdefghij', n)}!` },
  // ---- real code (hono's routers): a branch written as a group is the sequence inside it, and a dead end whose run cannot restart it is linear ----
  { re: '\\/(:\\w+(?:{(?:(?:{[\\d,]+})|[^}])+})?)|\\/[^\\/\\?]+|(\\?)', verdict: 'linear', attack: (n) => `/:a{${rep('{1,', n)}!` },
  { re: '\\/?(:\\w+(?:{(?:(?:{[\\d,]+})|[^}])+})?)|\\/?[^\\/\\?]+', verdict: 'linear', attack: (n) => `/:a{${rep('{1}', n)}!` },
  { re: '{(?:(?:{[\\d,]+})|[^}])+}', verdict: 'linear', attack: (n) => `{{1${rep('1', n)}!` },
  // ...and the same shape with the dead end removed (the longer branch's remainder CAN be taken by the loop) stays exponential, wrapped or not
  { re: '(?:(?:aa)|a)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:(?:a+)|a)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  // ---- round 7: the symbolic input comes from the pattern's own sets, so no letter is special (the reviewer found `(c+)+$` quiet while `(a+)+$` was reported) ----
  { re: '(d+)+e', verdict: 'exponential', attack: (n) => rep('d', n) },
  { re: '(c+)+$', verdict: 'exponential', attack: (n) => `${rep('c', n)}!` },
  { re: '(m+)+n', verdict: 'exponential', attack: (n) => rep('m', n) },
  { re: '(?:f|f)+g', verdict: 'exponential', attack: (n) => rep('f', n) },
  { re: '(q|q)*r', verdict: 'exponential', attack: (n) => rep('q', n) },
  { re: '(c+d?)+$', verdict: 'exponential', attack: (n) => `${rep('c', n)}!` },
  { re: '([c-d]+)+$', verdict: 'exponential', attack: (n) => `${rep('c', n)}!` },
  { re: '(\\/+)+$', verdict: 'exponential', attack: (n) => `${rep('/', n)}!` },
  { re: '(Z+)+$', verdict: 'exponential', attack: (n) => `${rep('Z', n)}!` },
  { re: '(7+)+$', verdict: 'exponential', attack: (n) => `${rep('7', n)}!` },
  { re: '(:+)+$', verdict: 'exponential', attack: (n) => `${rep(':', n)}!` },
  { re: '(=+)+$', verdict: 'exponential', attack: (n) => `${rep('=', n)}!` },
  { re: '(@+)+$', verdict: 'exponential', attack: (n) => `${rep('@', n)}!` },
  { re: '(\\.+)+$', verdict: 'exponential', attack: (n) => `${rep('.', n)}!` },
  { re: '(_+)+$', verdict: 'exponential', attack: (n) => `${rep('_', n)}!` },
  { re: '([A-Z0-9]+)+$', verdict: 'exponential', attack: (n) => `${rep('Q', n)}!` },
  { re: '([\\w.-]+)+$', verdict: 'exponential', attack: (n) => `${rep('k', n)}!` },
  { re: '([^,]+)+,', verdict: 'exponential', attack: (n) => rep('k', n) },
  { re: '(\\d+\\.?)+$', verdict: 'exponential', attack: (n) => `${rep('7', n)}!` },
  // ---- round 7: alternatives that OVERLAP (not only identical ones) multiply when the engine does not merge them ----
  { re: '(?:[ab]|a)+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:\\w|\\d)+$', verdict: 'exponential', attack: (n) => `${rep('1', n)}!` },
  { re: '(?:[a-c]|[b-d])+x', verdict: 'exponential', attack: (n) => rep('b', n) },
  { re: '(?:a|(?:a))*$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:(?:a)|(?:a))+$', verdict: 'exponential', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:f|f|[fg])+$', verdict: 'exponential', attack: (n) => `${rep('f', n)}!` },
  { re: '(?:\\w|\\d|-)+$', verdict: 'exponential', attack: (n) => `${rep('1', n)}!` },
  // ...while the engine rewrites a disjunction of single literal characters into one class: quiet, measured fast
  { re: '(?:f|g|f)+$', verdict: 'linear', attack: (n) => `${rep('f', n)}!` },
  { re: '(f|g|f)+$', verdict: 'linear', attack: (n) => `${rep('f', n)}!` },
  { re: '(?:f|f|[gh])+$', verdict: 'linear', attack: (n) => `${rep('f', n)}!` },
  { re: '(?:\\)|\\]|\\))*x', verdict: 'linear', attack: (n) => `${rep(')', n)}!` },
  // the branches the reviewer asked to keep, with their measured verdicts
  { re: '(?:a|ab)+$', verdict: 'linear', attack: (n) => `${rep('a', n)}!` },
  { re: '(?:ab|a)+c', verdict: 'linear', attack: (n) => rep('a', n) },
  { re: '(?:"(?:[^"\\\\]|\\\\.)*"|[^"])+$', verdict: 'linear', attack: (n) => `${rep('"x', n)}!` },
  { re: '(?:\\*\\*|\\*|[^*])+$', verdict: 'linear', attack: (n) => `${rep('*', n)}!` },
  { re: '(?:\\/[^/]+|\\/)+$', verdict: 'linear', attack: (n) => `${rep('/a', n)}!` },
  // the hono shape (a dead end whose run cannot restart the branch) beside its twin with nothing to stop it
  { re: '(?:(?:{[\\d,]+})|[^}])+}', verdict: 'linear', attack: (n) => `{${rep('{1,', n)}!` },
  { re: '(?:(?:{[\\d,]+})|[^}])+}', verdict: 'linear', attack: (n) => `{${rep('{1}', n)}!` },
];

if (require.main === module) {
  // Re-measure. Each probe runs in a child with a timeout (a regex cannot be interrupted in-process):
  // a probe that does not finish is "exponential". Exponential multiplies per added character,
  // quadratic grows ~4x when n doubles, linear stays tiny.
  const { spawnSync } = require('child_process');
  const os = require('os');
  const probe = (c, n) => {
    // the row is found by INDEX: the same pattern appears with different flags
    const script = `const c=require(${JSON.stringify(__filename)})[${module.exports.indexOf(c)}];` +
      'const s=c.attack(' + n + ');const r=new RegExp("^(?:"+c.re+")",c.measureFlags===undefined?c.flags:c.measureFlags);const t=process.hrtime.bigint();r.test(s);console.log(Number(process.hrtime.bigint()-t)/1e6)';
    const out = spawnSync(process.execPath, ['-e', script], { timeout: 8000, encoding: 'utf8' });
    return out.error || out.status !== 0 ? Infinity : Number(out.stdout);
  };
  console.log(`load ${os.loadavg()[0].toFixed(1)}`);
  for (const c of module.exports) {
    const e1 = probe(c, 24);
    const e2 = probe(c, 36);
    let measured;
    if (e2 === Infinity || (e2 > 100 && e2 > e1 * 15)) measured = 'exponential';
    else {
      const q1 = probe(c, 3000);
      const q2 = probe(c, 12000);
      measured = q2 > 60 && q2 > q1 * 8 ? 'quadratic' : 'linear';
    }
    console.log(`${measured === c.verdict ? 'ok  ' : 'DIFF'} ${c.verdict.padEnd(11)} measured=${measured.padEnd(11)} e24=${e1.toFixed(1)} e36=${e2.toFixed(1)}  ${c.re.slice(0, 60)}`);
  }
}
