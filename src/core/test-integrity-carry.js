'use strict';
/** What makes an added assertion carry on a removed one: same subject, modifiers, matcher (or a stricter one) and arguments. */

const STRICTER_MATCHER = { toEqual: ['toStrictEqual'], 'assert.equal': ['assert.strictEqual'], 'assert.deepEqual': ['assert.deepStrictEqual'] };
const PLAIN_RE = /^[\w\s\-:,'"=@#%&;<>!~`]*$/;
/** Is regex literal `added` the same as `old`, or `old` with only plain literal text around it (a required part)? */
function regexStricter(old, added) {
  const parse = (s) => /^\/((?:[^/\\\n]|\\.)+)\/([a-z]*)$/.exec(s);
  const o = parse(old);
  const n = parse(added);
  if (!o || !n || [...o[2]].sort().join('') !== [...n[2]].sort().join('')) return false;
  if (o[1] === n[1]) return true;
  for (let k = n[1].indexOf(o[1]); k >= 0; k = n[1].indexOf(o[1], k + 1)) {
    const pre = n[1].slice(0, k);
    const post = n[1].slice(k + o[1].length);
    const preBody = pre.startsWith('^') ? pre.slice(1) : pre;
    const postBody = post.endsWith('$') ? post.slice(0, -1) : post;
    if (o[1].startsWith('^') && pre) continue;
    if (/(?:^|[^\\])\$$/.test(o[1]) && post) continue;
    if (!PLAIN_RE.test(preBody) || !PLAIN_RE.test(postBody)) continue;
    if ((pre || post) && o[1].includes('|')) continue;
    return true;
  }
  return false;
}

/** The added call keeps the `await` / `return` in front of the removed one: without it the assertion's promise is dropped and never judged. */
const keepsLead = (old, added) => old.lead.every((w) => added.lead.includes(w));

/** The added call asserts what the removed one did: same subject, modifiers, matcher (or a stricter one), each regex argument the same or stricter. */
function callCarriesOn(old, added) {
  const flat = (s) => s.replace(/\s+/g, '').replace(/^await/, '');
  if (!keepsLead(old, added)) return false;
  if (flat(old.subject) !== flat(added.subject) || old.mods !== added.mods || old.args.length !== added.args.length) return false;
  if (old.matcher !== added.matcher && !(STRICTER_MATCHER[old.matcher] || []).includes(added.matcher)) return false;
  return old.args.every((x, k) => x === added.args[k] || regexStricter(x, added.args[k]));
}

/** Statements a diff removes that are assertions, whitespace collapsed (`squash`): an added line that is one of them verbatim is a move.
 *  It is a move even in a form callShape does not read (`for (...) assert.ok(...)`), provided it is proven to run where it stands. */
function removedAssertionTexts(prepared, isAssertion, squash) {
  const removedText = new Set();
  for (const p of prepared) p.sign.forEach((sg, i) => { if (sg === '-' && isAssertion(p, i)) removedText.add(squash(p.raw[i])); });
  return removedText;
}


module.exports = { keepsLead, callCarriesOn, removedAssertionTexts };
