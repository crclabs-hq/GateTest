'use strict';
/**
 * Which lines of a file hold a live-format credential? The one answer behind
 * the `liveFormatCredential` stamp (rule-standing.js `standingDecision`).
 *
 * A finding is another rule's business: it exists because a rule reported a
 * credential there. The judge answers one question about its text: is a value
 * in a provider or token format written here? So no exemption of a rule (a
 * comparison operand, a comment, a marker) is applied a second time; the only
 * values it passes over are the ones that cannot be live: a vendor's published
 * example, a visibly synthetic run, a stand-in word, the source of a regex.
 *
 * Formats are read from their one definition each: the secrets module's
 * vendor-shaped patterns, credential-formats.js, the Dockerfile vendor list.
 * Linear in the file: one pass per pattern and line, every helper is handed a
 * bounded slice, and `work` counts the characters handed over (a test pins it).
 */

const fs = require('fs');
const path = require('path');
const { CREDENTIAL_PATTERNS, EXTRA_PROVIDER_FORMATS, NAME_KEYED_KINDS } = require('./credential-formats');
const { logicalSpans } = require('./logical-spans');
const { ParseIndex } = require('./parse-index');
const { resolveExpansions } = require('./secret-value-shape');
const { PLACEHOLDER_VALUE_RE } = require('./env-placeholder');
const { connectionStringIsDevDefault } = require('./connection-string-mask');
const { queryCarriesPassword, DB_URL_PARTS_RE, LOOPBACK_HOST_RE } = require('./db-url-credentials');
const { findAstReconstructedSecrets } = require('./ast-secrets');

const PEM_WINDOW_LINES = 200;
const PEM_MARK_RE = /-----(BEGIN|END) [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/g;
const KEY_MATERIAL_RE = /[A-Za-z0-9+/=]{48,}/g;
const SYNTHETIC_RUN_RE = /(.)\1{5,}|(.{2,4})\2{3,}/;
const LOCAL_HOST_RE = /^localhost\.localdomain$/i; // `host.docker.internal` is another machine's name for this one: judged live
const ODD_USERINFO_RE = /^[a-z][a-z0-9+.-]{0,20}:\/\/[^:@/?#]*:(?!\d{1,5}(?:[/?#,]|$))([^@]*)@/i; // a raw `/`, `?` or `#` in the password, or no host after it
const QUERY_HOST_RE = /[?&]host(?:addr)?=/i; // replaces the host written before it
const URL_HOSTS_MAX = 16; // past this the URL counts as live: never a silent pass
const JWT_RUN_RE = /(?<![\w-])[\w-]+(?:\.[\w-]+){2,}/g;
const JOINED_LITERALS_RE = /(["'`])\s*\+\s*\1/g;
const JS_FILE_RE = /\.(?:[cm]?jsx?|tsx?)$/i;
const URL_CONTEXT = 200; // characters of the line around a URL a stand-in test may read
const URL_MAX = 4096;
const SHORTEST_FORMAT = 16; // characters; no format is shorter
const DIRECT_READ_MAX = 64 * 1024 * 1024;

const work = { chars: 0 };

/** Eight or more characters each one code point after (or before) the last. */
function hasSequentialRun(value, n = 8) {
  let up = 1;
  let down = 1;
  for (let i = 1; i < value.length; i += 1) {
    const d = value.charCodeAt(i) - value.charCodeAt(i - 1);
    up = d === 1 ? up + 1 : 1;
    down = d === -1 ? down + 1 : 1;
    if (up >= n || down >= n) return true;
  }
  return false;
}

let shared = null;
let formats = null;

/** @returns {Array<{type: string, regex: RegExp}>} every provider format, keys, tokens and webhook URLs */
function providerFormats() {
  if (formats) return formats;
  const Secrets = require('../modules/secrets'); // on first use: secrets.js imports this file
  shared = new Secrets();
  const own = (re) => new RegExp(re.source.replace(/\\b$/, ''), 'g'); // a key may end in `-`
  const separately = new Set(['private-key', 'jwt']);
  formats = [
    ...shared.patterns.filter((p) => Secrets.VENDOR_SHAPED_TYPES.has(p.type) && p.type !== 'Private Key').map((p) => ({ type: p.type, regex: own(p.regex) })),
    ...[...CREDENTIAL_PATTERNS, ...EXTRA_PROVIDER_FORMATS].filter((p) => !NAME_KEYED_KINDS.has(p.kind) && !separately.has(p.kind)).map((p) => ({ type: p.kind, regex: own(p.re) })),
    ...require('./ast-dockerfile').VENDOR_SECRET_PATTERNS.filter((p) => !separately.has(p.name)).map((p) => ({ type: p.name, regex: own(p.pattern) })),
  ];
  formats.published = Secrets.PUBLISHED_EXAMPLE_CREDENTIALS;
  formats.database = shared.patterns.find((p) => p.type === 'Database URL').regex;
  formats.jwt = new RegExp(`^(?:${CREDENTIAL_PATTERNS.find((p) => p.kind === 'jwt').re.source})`);
  formats.markers = [...formats, { type: 'Private Key', regex: new RegExp(PEM_MARK_RE.source) }, { type: 'Database URL', regex: formats.database }, { type: 'jwt', regex: /eyJ/ }];
  return formats;
}

/** A value that authenticates nothing: published, synthetic, or words saying so. */
function cannotBeLive(value) {
  work.chars += value.length;
  return providerFormats().published.has(value) || SYNTHETIC_RUN_RE.test(value) || hasSequentialRun(value)
    || PLACEHOLDER_VALUE_RE.test(value.toLowerCase().replace(/x{3,5}|(?<=[a-z0-9])todo|todo(?=[a-z0-9])/g, '')); // three x or four letters inside a random run are chance
}

/** Every JSON Web Token in `text` (header.payload.signature), wherever its dotted run starts. */
function* jwts(text) {
  for (const run of text.matchAll(JWT_RUN_RE)) {
    const parts = run[0].split('.');
    let at = run.index;
    for (let k = 0; k + 2 < parts.length; k += 1) {
      const start = parts[k].search(/\beyJ/);
      if (start !== -1 && parts[k].length - start >= 13) {
        const token = `${parts[k].slice(start)}.${parts[k + 1]}.${parts[k + 2]}`;
        work.chars += token.length;
        if (parts[k + 1].length >= 10 && parts[k + 2].length >= 10 && providerFormats().jwt.test(token)) yield { index: at + start, value: token, tail: parts[k + 2] };
      }
      at += parts[k].length + 1;
    }
  }
}

/** `[userinfo prefix, password, hosts, rest]` of a resolved database URL. */
function urlParts(resolved) {
  const plain = resolved.match(DB_URL_PARTS_RE);
  const odd = plain && plain[2] ? null : resolved.match(ODD_USERINFO_RE);
  const password = odd ? odd[1] : (plain && plain[2]) || '';
  const start = odd ? odd[0].length : plain ? plain[0].length - plain[3].length : 0;
  const end = resolved.slice(start).search(/[/?#]/);
  const authority = end === -1 ? resolved.slice(start) : resolved.slice(start, start + end);
  return [resolved.slice(0, start), password, authority.split(',').filter(Boolean), resolved.slice(start + authority.length)];
}

/** One URL with at most one host: a real password on a host that is not this machine? */
function hostUrlIsLive(url, before, follows) {
  const context = before + url + follows;
  work.chars += url.length + context.length + follows.length;
  if (shared._databaseUrlIsPlaceholder(url, false, context) || connectionStringIsDevDefault(url, context)) return false;
  const [, password, [host = '']] = urlParts(resolveExpansions(url));
  if (!password && !queryCarriesPassword(url)) return false;
  const name = host.startsWith('[') ? host.replace(/\].*$/, ']') : host.split(':')[0];
  return QUERY_HOST_RE.test(url) || !(LOOPBACK_HOST_RE.test(name) || LOCAL_HOST_RE.test(name));
}

/**
 * A database URL with a real password on a host that is not this machine
 * (lead decision 2026-11-30: it keeps blocking). Every host of a host list is
 * judged. A URL spelled as adjacent string literals is re-joined; several in
 * one unquoted run are judged each.
 */
function databaseUrlIsLive(match, line, at) {
  const follows = line.slice(at + match.length, at + match.length + 16);
  const spelled = /^(["'`])\s*\+\s*\1/.test(follows) ? line.slice(at, at + URL_MAX).replace(JOINED_LITERALS_RE, '').split(/['"`\s]/)[0] : match;
  const before = line.slice(Math.max(0, at - URL_CONTEXT), at);
  return spelled.split(/[,;|](?=[a-z][a-z0-9+.-]{0,20}:\/\/)/i).some((piece) => {
    const url = piece.slice(0, URL_MAX);
    const [prefix, , hosts, rest] = urlParts(resolveExpansions(url));
    if (hosts.length < 2) return hostUrlIsLive(url, before, follows);
    return hosts.length > URL_HOSTS_MAX || hosts.some((host) => hostUrlIsLive(prefix + host + rest, before, follows));
  });
}

const random = (run) => !SYNTHETIC_RUN_RE.test(run.slice(-32));

/**
 * Lines whose PEM header has key material behind it: on its own line or the
 * next one, or spelled in pieces (array elements, `+` operands, short lines,
 * continuations) up to an END marker. Regions between markers are disjoint.
 */
function pemHeaders(lines) {
  const marks = [];
  const material = lines.map(() => -1); // last column where random key material starts
  lines.forEach((line, i) => {
    for (const m of line.matchAll(PEM_MARK_RE)) marks.push({ i, at: m.index, after: m.index + m[0].length, begin: m[1] === 'BEGIN' });
    for (const m of line.matchAll(KEY_MATERIAL_RE)) if (random(m[0])) material[i] = m.index;
  });
  const live = [];
  let nextLive = null; // the closest header below that is live, with no END between
  for (let k = marks.length - 1; k >= 0; k -= 1) {
    const mark = marks[k];
    const next = marks[k + 1];
    if (!mark.begin) { nextLive = null; continue; }
    let is = material[mark.i] >= mark.after || (material[mark.i + 1] !== undefined && material[mark.i + 1] >= 0);
    if (!is && next && !next.begin && next.i - mark.i < PEM_WINDOW_LINES) {
      const rows = mark.i === next.i ? [lines[mark.i].slice(mark.after, next.at)]
        : [lines[mark.i].slice(mark.after), ...lines.slice(mark.i + 1, next.i), lines[next.i].slice(0, next.at)];
      const pieces = rows.join('\n').split(/\\[nr]?|["'`,\s]+/);
      const body = pieces.filter((piece) => /^[A-Za-z0-9+/=]{8,}$/.test(piece)).join('');
      work.chars += rows.reduce((n, r) => n + r.length, 0);
      is = body.length >= 48 && /[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body) && random(body);
    }
    if (!is && next && next.begin && nextLive) is = nextLive.i - mark.i < PEM_WINDOW_LINES;
    if (is) { live.push(mark); nextLive = mark; }
  }
  return live;
}

/**
 * Is column `col` of line `i` inside a regex literal, PROVEN by a parse of the
 * whole file? No parse (another dialect, a syntax error, no parser) proves
 * nothing, and the answer is no: the value is judged, never skipped.
 */
function regexReader(content, rel, parseIndex) {
  let ranges = null;
  const starts = [0]; // offset of each line
  for (const m of content.matchAll(/\r?\n/g)) starts.push(m.index + m[0].length);
  const read = () => {
    const parsed = (parseIndex || new ParseIndex()).parse(rel, content);
    ranges = [];
    if (!parsed.ok || parsed.dialect !== 'estree') return;
    const open = [parsed.ast]; // a stack of our own: a long `+` chain nests deeper than the call stack
    while (open.length > 0) {
      const node = open.pop();
      if (node.type === 'Literal' && node.regex) ranges.push([node.start, node.end]);
      else for (const child of Object.values(node)) if (child && typeof child === 'object') open.push(child);
    }
    ranges.sort((a, b) => a[0] - b[0]);
  };
  return (i, col) => {
    if (ranges === null) read();
    const offset = starts[i] + col;
    let lo = 0;
    let hi = ranges.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ranges[mid][0] <= offset) lo = mid + 1; else hi = mid; }
    return lo > 0 && offset < ranges[lo - 1][1];
  };
}

/** Candidate values of one line, in no order: `{ type, index, value, live() }`. */
function* candidates(line, only) {
  const list = providerFormats();
  for (const f of list) {
    if (only && !only.has(f.type)) continue;
    for (const m of line.matchAll(f.regex)) yield { type: f.type, index: m.index, value: m[0], live: () => !cannotBeLive(m[0]) };
  }
  if (!only || only.has('Database URL')) {
    for (const m of line.matchAll(list.database)) yield { type: 'Database URL', index: m.index, value: m[0], live: () => databaseUrlIsLive(m[0], line, m.index) };
  }
  if (!only || only.has('jwt')) {
    for (const t of jwts(line)) yield { type: 'jwt', index: t.index, value: t.value, live: () => !list.published.has(t.value) && random(t.tail) };
  }
}

/** The first live value of `line`, or null. `skip` holds values already judged. */
function liveIn(line, only, inRegex, skip) {
  for (const c of candidates(line, only)) {
    if (skip && skip.has(c.value)) continue;
    if (!c.live()) continue;
    if (!(inRegex && inRegex(c.index))) return c;
  }
  return null;
}

/**
 * Every line of `content` holding a live-format credential.
 * @param {string} content @param {string} rel
 * @param {{only?: Set<string>, parseIndex?: object}} [options] - `only`: the format types asked about
 * @returns {Map<number, {type: string, value: string}>} 1-based line -> its first live value
 */
function liveFormatHits(content, rel, options = {}) {
  const { only } = options;
  providerFormats();
  const lines = content.split(/\r?\n/);
  const hits = new Map();
  const js = JS_FILE_RE.test(rel);
  const inRegex = js ? regexReader(content, rel, options.parseIndex) : null;
  lines.forEach((line, i) => {
    if (line.length < SHORTEST_FORMAT) return;
    let hit = liveIn(line, only, inRegex && ((col) => inRegex(i, col)), null);
    const joined = hit ? line : line.replace(JOINED_LITERALS_RE, '');
    if (joined !== line) hit = liveIn(joined, only, null, new Set([...candidates(line, only)].map((c) => c.value)));
    if (hit) hits.set(i + 1, { type: hit.type, value: hit.value });
  });
  if (!only || only.has('Private Key')) {
    for (const h of pemHeaders(lines)) if (!hits.has(h.i + 1) && !(inRegex && inRegex(h.i, h.at))) hits.set(h.i + 1, { type: 'Private Key', value: lines[h.i].slice(h.at, h.after) });
    const joined = lines.map((line) => line.replace(JOINED_LITERALS_RE, '')); // a header spelled in pieces
    const split = new Set(lines.flatMap((line, i) => (joined[i] === line ? [] : [i])));
    if (split.size > 0) for (const h of pemHeaders(joined)) if (split.has(h.i) && !hits.has(h.i + 1)) hits.set(h.i + 1, { type: 'Private Key', value: joined[h.i].slice(h.at, h.after) });
  }
  if (js) {
    const built = findAstReconstructedSecrets(rel, content, { parseIndex: options.parseIndex || null, vendorPatterns: formats.markers });
    for (const b of built) {
      if (hits.has(b.line)) continue;
      const text = b.value.split(/\r?\n/);
      const value = text.map((t) => liveIn(t, only, null, null)).find(Boolean) || ((!only || only.has('Private Key')) && pemHeaders(text).length ? { type: 'Private Key', value: b.match } : null);
      if (value) hits.set(b.line, { type: value.type, value: value.value });
    }
  }
  return hits;
}

/**
 * The judge of one file. `at(line)` answers for the whole logical line (see
 * logical-spans.js); `at(0)` for the whole file.
 */
function liveFormatJudge(content, rel, options) {
  const hits = liveFormatHits(content, rel, options);
  const lines = content.split(/\r?\n/);
  const span = hits.size > 0 ? logicalSpans(lines, rel) : null;
  const before = [0]; // before[n]: live lines among the first n
  for (let n = 1; n <= lines.length; n += 1) before.push(before[n - 1] + (hits.has(n) ? 1 : 0));
  return {
    hits,
    at(line) {
      if (hits.size === 0) return false;
      if (!line || line > lines.length) return true; // the finding names no line of this file: the file's answer
      const [first, last] = span(line - 1);
      return before[last + 1] > before[first];
    },
  };
}

/** Does any of these 1-based lines (or its logical line) hold a live-format credential? */
function anyLineLive(content, rel, lineNumbers, options) {
  if (lineNumbers.length === 0) return false;
  const judge = liveFormatJudge(content, rel, options);
  return lineNumbers.some((n) => judge.at(n));
}

/** The file's text. The run's cache holds no file over 2 MB; a finding in one is judged all the same. */
function textOf(cache, rel) {
  const cached = cache.read(rel);
  if (typeof cached === 'string') return cached;
  try {
    const abs = path.isAbsolute(rel) ? rel : path.join(cache.projectRoot || process.cwd(), rel);
    return fs.statSync(abs).size <= DIRECT_READ_MAX ? fs.readFileSync(abs, 'utf-8') : null;
  } catch {
    return null; // the caller keeps the finding blocking
  }
}

const memo = new WeakMap();

/**
 * Stamp a failing secrets-family check whose logical line holds a live-format
 * credential outside a test tree. `cache` is the run's source cache. A file
 * that cannot be read is not evidence of safety: the finding keeps blocking.
 */
function stampLiveFormat(check, family, module, cache) {
  const rel = String(check.file || check.filePath || '').replace(/\\/g, '/');
  if (family !== 'secrets' || module === 'secrets' || check.liveFormatCredential || !rel || !cache) return;
  providerFormats();
  const root = String(cache.projectRoot || '').replace(/\\/g, '/');
  if (shared._isTestPath(root && rel.startsWith(`${root}/`) ? rel.slice(root.length + 1) : rel)) return;
  if (!memo.has(cache)) memo.set(cache, new Map());
  const byFile = memo.get(cache);
  if (!byFile.has(rel)) {
    const text = textOf(cache, rel);
    byFile.set(rel, text === null ? { at: () => true } : liveFormatJudge(text, rel));
  }
  if (byFile.get(rel).at(check.line || 0)) check.liveFormatCredential = true;
}

module.exports = { SYNTHETIC_RUN_RE, KEY_MATERIAL_RE, hasSequentialRun, liveFormatHits, anyLineLive, stampLiveFormat, work };
