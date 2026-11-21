/**
 * Credential-shaped string finder for generated artifacts. LINEAR by
 * construction: the text is customer-controlled (files up to 400 KB), so no
 * pattern here is a backtracking regex over it. Each format is an anchor (a
 * rare literal found with indexOf) followed by deterministic, bounded runs of
 * one character class, separated by literals that are NOT in the class, so no
 * step ever needs to backtrack. Cost is (anchor hits) x (a bounded window).
 *
 * The engine's own vendor-shaped table (src/modules/secrets.js) is imported
 * for the formats it carries; those are single-class greedy patterns and are
 * measured linear in tests/fix-path-screening.test.js. A deadline is checked
 * between formats and every few hundred anchor hits: the caller treats a
 * `timedOut` result as a refusal, never as a pass.
 *
 * Placeholders are recognised only in a recognised placeholder FORM: the whole
 * body is mask characters, or placeholder words, or an exact published
 * example. A placeholder word merely occurring inside a random body is not one.
 */

'use strict';

const { buildSecretPatterns, VENDOR_SHAPED_TYPES, PUBLISHED_EXAMPLE_CREDENTIALS } = require('../../../src/modules/secrets');

const LOWER = 'abcdefghijklmnopqrstuvwxyz';
const UPPER = LOWER.toUpperCase();
const DIGIT = '0123456789';
const chars = (s) => { const t = new Uint8Array(256); for (const c of s) t[c.charCodeAt(0)] = 1; return t; };
const inSet = (s) => (c) => c < 256 && s[c] === 1;
const notInSet = (s) => (c) => c >= 256 || s[c] !== 1;

const ID = inSet(chars(`${LOWER}${UPPER}${DIGIT}_-`));
const ALNUM = inSet(chars(`${LOWER}${UPPER}${DIGIT}`));
const B64 = inSet(chars(`${LOWER}${UPPER}${DIGIT}+/=`));
const UPDIG = inSet(chars(`${UPPER}${DIGIT}`));
const SLACK = inSet(chars(`${LOWER}${UPPER}${DIGIT}-`));
const WS = inSet(chars(' \t\r\n\f\v'));
const WORD = inSet(chars(`${LOWER}${UPPER}${DIGIT}_`));
const QUOTE = inSet(chars('"\''));
const COLON_EQ = inSet(chars(':='));
const SEP_KEY = inSet(chars('"\' \t:='));
const USER = notInSet(chars(' \t\r\n\f\v:@/\'"`'));
const PASS = notInSet(chars(' \t\r\n\f\v@/\'"`'));
const HOST = notInSet(chars(' \t\r\n\f\v\'"`'));
const UPPER_ONLY = inSet(chars(UPPER));
const SCHEME = inSet(chars(`${LOWER}${UPPER}${DIGIT}+.-`));

const RUN_CAP = 255;
const WINDOW = 16384; // an 8192-bit private key is about 7.8 KB of base64
const LONG_RUN = 4096; // user/password runs: O(1) through the class table
const WB = 'WB'; // end boundary: the next character is not a word character

// anchors: literals the format starts with. seq: literal strings and
// [class, min, max] runs. ci: case-insensitive literals. wb: no word char
// before the anchor. last: the body is the final run (else: after the anchor).
const SEQ_FORMATS = [
  { id: 'anthropic-key', anchors: ['sk-ant-'], wb: true, seq: ['sk-ant-', [ID, 32, RUN_CAP]] },
  { id: 'stripe-key', anchors: ['sk_live_', 'sk_test_', 'rk_live_', 'rk_test_'], wb: true, seq: ['XX', [ALNUM, 20, RUN_CAP]], prefixLen: 8 },
  { id: 'stripe-webhook', anchors: ['whsec_'], wb: true, seq: ['whsec_', [B64, 20, RUN_CAP]] },
  { id: 'github-token', anchors: ['ghu_', 'ghs_', 'ghr_'], wb: true, seq: ['XX', [ALNUM, 36, RUN_CAP]], prefixLen: 4 },
  { id: 'npm-token', anchors: ['npm_'], wb: true, seq: ['npm_', [ALNUM, 30, RUN_CAP]] },
  { id: 'aws-key-id', anchors: ['AKIA', 'ASIA'], wb: true, seq: ['XX', [UPDIG, 16, 16], WB], prefixLen: 4 },
  { id: 'aws-secret-key', anchors: ['secret_access_key', 'secret-access-key', 'secretaccesskey'], ci: true, seq: ['XX', [SEP_KEY, 1, 6], [B64, 40, 40], WB], last: true, prefixLen: 0 },
  { id: 'google-key', anchors: ['AIza'], wb: true, seq: ['AIza', [ID, 35, 35], WB] },
  { id: 'slack-token', anchors: ['xoxa-', 'xoxb-', 'xoxp-', 'xoxr-', 'xoxs-'], wb: true, seq: ['XX', [SLACK, 10, RUN_CAP]], prefixLen: 5 },
  { id: 'sendgrid-key', anchors: ['SG.'], wb: true, seq: ['SG.', [ID, 16, RUN_CAP], '.', [ID, 16, RUN_CAP]] },
  { id: 'jwt', anchors: ['eyJ'], wb: true, seq: ['eyJ', [ID, 8, 512], '.eyJ', [ID, 8, 512], '.', [ID, 8, 512]] },
  { id: 'basic-auth-header', anchors: ['authorization'], ci: true, wb: true,
    seq: ['authorization', [QUOTE, 0, 1], [WS, 0, 8], [COLON_EQ, 1, 1], [WS, 0, 8], [QUOTE, 0, 1], 'basic', [WS, 1, 8], [B64, 16, RUN_CAP]], last: true },
];

function isWordAt(text, i) { return i >= 0 && i < text.length && WORD(text.charCodeAt(i)); }

const TABLE_MIN_MAX = 16;

/**
 * End of the run of `cls` characters starting at i, capped at i+max, or -1 when
 * shorter than `min`. Long runs read a once-per-text table of "next character
 * outside the class", so every run is O(1) however often an anchor repeats.
 */
function run(ctx, i, cls, min, max) {
  const text = ctx.text;
  let end;
  if (max > TABLE_MIN_MAX) {
    let next = ctx.tables.get(cls);
    if (!next) {
      next = new Int32Array(text.length + 1);
      next[text.length] = text.length;
      for (let k = text.length - 1; k >= 0; k -= 1) next[k] = cls(text.charCodeAt(k)) ? next[k + 1] : k;
      ctx.tables.set(cls, next);
    }
    end = Math.min(next[i] === undefined ? i : next[i], i + max);
  } else {
    end = i;
    const lim = Math.min(text.length, i + max);
    while (end < lim && cls(text.charCodeAt(end))) end += 1;
  }
  return end - i >= min ? end : -1;
}

/** Match a format's sequence at `at` (the anchor start). Returns {end, lastStart} or null. */
function matchSeq(ctx, hay, at, spec, anchor) {
  const text = ctx.text;
  let p = at;
  let lastStart = at;
  for (const item of spec.seq) {
    if (item === WB) { if (isWordAt(text, p)) return null; continue; }
    if (typeof item === 'string') {
      const lit = item === 'XX' ? anchor : item;
      if (!hay.startsWith(spec.ci ? lit.toLowerCase() : lit, p)) return null;
      p += lit.length;
      continue;
    }
    const end = run(ctx, p, item[0], item[1], item[2]);
    if (end < 0) return null;
    lastStart = p;
    p = end;
  }
  return { end: p, lastStart };
}

function bodyOf(text, at, hit, spec, anchor) {
  if (spec.last) return text.slice(hit.lastStart, hit.end);
  return text.slice(at + (spec.prefixLen === undefined ? anchor.length : spec.prefixLen), hit.end);
}

function scanSeq(ctx, lower, spec, out, expired) {
  const text = ctx.text;
  const hay = spec.ci ? lower : text;
  for (const anchor of spec.anchors) {
    let from = 0;
    let steps = 0;
    for (;;) {
      const at = hay.indexOf(anchor, from);
      if (at < 0) break;
      steps += 1;
      if (steps % 256 === 0 && expired()) return false;
      const okBoundary = !spec.wb || !isWordAt(text, at - 1);
      const hit = okBoundary ? matchSeq(ctx, hay, at, spec, anchor) : null;
      if (hit) { out.push({ id: spec.id, match: text.slice(at, hit.end), body: bodyOf(text, at, hit, spec, anchor) }); from = hit.end; } else from = at + 1;
    }
  }
  return true;
}

/** scheme://user:password@host, the password and host bounded. */
function scanUrlUserinfo(ctx, out, expired) {
  const text = ctx.text;
  let from = 0;
  let steps = 0;
  for (;;) {
    const at = text.indexOf('://', from);
    if (at < 0) return true;
    steps += 1;
    if (steps % 256 === 0 && expired()) return false;
    from = at + 3;
    let s = at;
    while (s > 0 && at - s < 20 && SCHEME(text.charCodeAt(s - 1))) s -= 1;
    if (s === at || !/[A-Za-z]/.test(text[s])) continue;
    const a = run(ctx, at + 3, USER, 1, LONG_RUN);
    if (a < 0 || text[a] !== ':') continue;
    const b = run(ctx, a + 1, PASS, 3, LONG_RUN);
    if (b < 0) continue;
    if (b - (a + 1) >= LONG_RUN && text[b] !== '@') {
      // The password run hit its cap: fail closed (a 4 KB "password" after user: is treated as a credential).
      out.push({ id: 'url-userinfo', match: text.slice(s, b), body: text.slice(a + 1, b), url: true });
      from = b;
      continue;
    }
    if (text[b] !== '@') continue;
    const c = run(ctx, b + 1, HOST, 1, 200);
    if (c < 0) continue;
    out.push({ id: 'url-userinfo', match: text.slice(s, c), body: text.slice(a + 1, b), url: true });
    from = c;
  }
}

/** A key block: header, then at least 24 key-material characters, then an END marker. */
function scanPrivateKey(ctx, out, expired) {
  const text = ctx.text;
  const begin = `${'-'.repeat(5)}BEGIN `;
  const kind = `${'PRIV'}${'ATE'} KEY${'-'.repeat(5)}`;
  const endMark = `${'-'.repeat(5)}END`;
  let from = 0;
  let steps = 0;
  let nextEnd = -2;
  for (;;) {
    const at = text.indexOf(begin, from);
    if (at < 0) return true;
    steps += 1;
    if (steps % 256 === 0 && expired()) return false;
    from = at + 1;
    let p = at + begin.length;
    for (let k = 0; k < 4 && !text.startsWith(kind, p); k += 1) {
      const e = run(ctx, p, UPPER_ONLY, 2, 10);
      if (e < 0 || text[e] !== ' ') { p = -1; break; }
      p = e + 1;
    }
    if (p < 0 || !text.startsWith(kind, p)) continue;
    const bodyStart = p + kind.length;
    // The next END marker is found once and reused: never a rescan per header.
    if (nextEnd !== -1 && nextEnd < bodyStart) nextEnd = text.indexOf(endMark, bodyStart);
    if (nextEnd < 0 || nextEnd - bodyStart > WINDOW) continue;
    const material = text.slice(bodyStart, nextEnd).replace(/\s+/g, '');
    if (material.length < 24 || !/^[A-Za-z0-9+/=]+$/.test(material)) continue;
    out.push({ id: 'private-key-block', match: text.slice(at, nextEnd + endMark.length), body: material });
    from = nextEnd + endMark.length;
  }
}

// Engine formats: imported, single greedy class each (no nested quantifier).
const ENGINE = buildSecretPatterns()
  .filter((p) => VENDOR_SHAPED_TYPES.has(p.type) && p.type !== 'Private Key')
  .map((p) => ({ id: `engine:${p.type}`, re: new RegExp(p.regex.source, p.regex.flags.includes('g') ? p.regex.flags : `${p.regex.flags}g`) }));

const PLACEHOLDER_WORDS = new Set(['redacted', 'your', 'key', 'here', 'example', 'placeholder', 'changeme', 'replace', 'me', 'insert',
  'dummy', 'fake', 'sample', 'token', 'secret', 'goes', 'api', 'test', 'id', 'value', 'xxx']);
const MASK_ONLY = /^[xX*•#]+$/;
const URL_PASSWORD_FORMS = [/^\$\{[^}]{1,64}\}$/, /^\$[A-Za-z_]\w{0,63}$/, /^<[^>]{1,64}>$/, /^(?:password|pass|passwd|pwd|changeme|secret)$/i, /^[xX*•]{3,}$/];

/** True only when the WHOLE body is a placeholder: masks, placeholder words, or a published example. */
function isPlaceholderBody(body) {
  if (PUBLISHED_EXAMPLE_CREDENTIALS.has(body)) return true;
  const segs = body.split(/[_\-.]+/).filter(Boolean);
  if (segs.length === 0) return body.length > 0;
  return segs.every((s) => MASK_ONLY.test(s) || PLACEHOLDER_WORDS.has(s.toLowerCase()) || /^api\d{2}$/i.test(s) || /^0+$/.test(s));
}

function isPlaceholder(hit) {
  if (PUBLISHED_EXAMPLE_CREDENTIALS.has(hit.match)) return true;
  if (hit.url) return URL_PASSWORD_FORMS.some((re) => re.test(hit.body));
  return isPlaceholderBody(hit.body);
}

/**
 * Every credential-shaped (non-placeholder) match in `text`.
 * @returns {{ found: Array<{id: string, match: string}>, timedOut: boolean }}
 */
function scanCredentials(text, { deadline = Infinity } = {}) {
  const src = typeof text === 'string' ? text : '';
  const hits = [];
  const expired = () => Date.now() > deadline;
  const lower = src.toLowerCase();
  const ctx = { text: src, tables: new Map() };
  let finished = true;
  for (const spec of SEQ_FORMATS) { if (finished) finished = !expired() && scanSeq(ctx, lower, spec, hits, expired); }
  if (finished) finished = !expired() && scanUrlUserinfo(ctx, hits, expired);
  if (finished) finished = !expired() && scanPrivateKey(ctx, hits, expired);
  for (const f of ENGINE) {
    if (!finished || expired()) { finished = false; break; }
    f.re.lastIndex = 0;
    for (const m of src.match(f.re) || []) hits.push({ id: f.id, match: m, body: m.replace(/^(?:[A-Za-z]{2,10}[_-]){1,3}/, '') });
  }
  return { found: hits.filter((h) => !isPlaceholder(h)).map((h) => ({ id: h.id, match: h.match })), timedOut: !finished };
}

/** Every format (engine ones included) as a callable, for the per-format timing test. */
function formatProbes() {
  const fresh = (text) => ({ text, tables: new Map() });
  const probes = SEQ_FORMATS.map((spec) => ({ id: spec.id, run: (text) => { const out = []; scanSeq(fresh(text), text.toLowerCase(), spec, out, () => false); return out; } }));
  probes.push({ id: 'url-userinfo', run: (text) => { const out = []; scanUrlUserinfo(fresh(text), out, () => false); return out; } });
  probes.push({ id: 'private-key-block', run: (text) => { const out = []; scanPrivateKey(fresh(text), out, () => false); return out; } });
  for (const f of ENGINE) probes.push({ id: f.id, run: (text) => { f.re.lastIndex = 0; return text.match(f.re) || []; } });
  return probes;
}

module.exports = { scanCredentials, formatProbes, isPlaceholderBody, SEQ_FORMAT_ANCHORS: SEQ_FORMATS.flatMap((s) => s.anchors) };
