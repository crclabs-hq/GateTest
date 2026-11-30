'use strict';
/**
 * Which lines of a file hold a live-format credential? The one answer behind
 * the `liveFormatCredential` stamp (rule-standing.js `standingDecision`).
 *
 * There is no second detector here. `isLiveFormat` judges a value the secrets
 * module matched, and `liveFormatLines` asks that module's own per-file
 * detector (`_findInContent`), so every value on a line, a literal split over
 * `+` or `.join`, a PEM body and a database URL get the same answer whichever
 * module reports the line. The runner applies `stampLiveFormat` to every
 * secrets-family finding: secrets.js cedes a line to `security:secret`, and a
 * Dockerfile or Terraform rule reports lines secrets.js never reads.
 */

const { resolveExpansions } = require('./secret-value-shape');
const { connectionStringIsDevDefault } = require('./connection-string-mask');
const { queryCarriesPassword, DB_URL_PARTS_RE, LOOPBACK_HOST_RE } = require('./db-url-credentials');

const PEM_WINDOW_LINES = 200;
const PEM_END_RE = /-----END [A-Z ]*PRIVATE KEY(?: BLOCK)?-----/;
const KEY_MATERIAL_RE = /[A-Za-z0-9+/=]{48,}/g;
const SYNTHETIC_RUN_RE = /(.)\1{5,}|(.{2,4})\2{3,}/;
const LOCAL_HOST_RE = /^(?:host\.docker\.internal|localhost\.localdomain)$/i;

/**
 * Key material behind a PEM header: on the header's own line or the next one,
 * or, with an END marker in reach, spelled in pieces (array elements, `+`
 * operands, short lines) that join to a key body.
 */
function pemHasKeyMaterial(lines, i, header) {
  const at = lines[i].indexOf(header);
  const after = at === -1 ? lines[i] : lines[i].slice(at + header.length);
  const random = (run) => !SYNTHETIC_RUN_RE.test(run.slice(-32));
  if ((`${after}\n${lines[i + 1] || ''}`.match(KEY_MATERIAL_RE) || []).some(random)) return true;
  const rest = [after, ...lines.slice(i + 1, i + PEM_WINDOW_LINES)].join('\n');
  const end = PEM_END_RE.exec(rest);
  if (!end) return false;
  const body = rest.slice(0, end.index).split(/\\[nr]|["'`,\s]+/).filter((piece) => /^[A-Za-z0-9+/=]{8,}$/.test(piece)).join('');
  return body.length >= 48 && /[A-Z]/.test(body) && /[a-z]/.test(body) && /\d/.test(body) && random(body);
}

/**
 * A database URL with a real password on a host that is not this machine
 * (lead decision 2026-11-30: it keeps blocking). `line` and `at` re-join a URL
 * written as adjacent string literals.
 */
function databaseUrlIsLive(mod, match, line, at) {
  const spelled = line.slice(at).replace(/(["'`])\s*\+\s*\1/g, '').split(/['"`\s]/)[0];
  const url = spelled.length > match.length ? spelled : match;
  if (mod._databaseUrlIsPlaceholder(url, false, line) || connectionStringIsDevDefault(url, line)) return false;
  const [, , password = '', host = ''] = resolveExpansions(url).match(DB_URL_PARTS_RE) || [];
  return Boolean(password || queryCarriesPassword(url)) && !LOOPBACK_HOST_RE.test(host) && !LOCAL_HOST_RE.test(host);
}

/** Can a match of this pattern ever be live-format? (A name-keyed pattern cannot: its value has no format.) */
function hasLiveFormat(mod, pattern) {
  return pattern.type === 'Database URL' || mod.constructor.VENDOR_SHAPED_TYPES.has(pattern.type);
}

/** @param {RegExpExecArray} m - the match, on `lines[i]` or a length-changing rewrite of it */
function isLiveFormat(mod, pattern, m, lines, i) {
  if (pattern.type === 'Database URL') return databaseUrlIsLive(mod, m[0], lines[i], Math.max(0, lines[i].indexOf(m[0])));
  return mod._couldBeLive(pattern, m[0], lines, i);
}

let shared = null;
const memo = new WeakMap();

/** 1-based numbers of the lines of `content` that hold a live-format credential. */
function liveFormatLines(content, rel) {
  if (!shared) shared = new (require('../modules/secrets'))(); // loaded on first use: secrets.js imports this file
  const { found } = shared._findInContent(content, rel, rel, rel, { addCheck() {} });
  return new Set(found.filter((f) => f.liveFormat).map((f) => f.line));
}

/**
 * Stamp a failing secrets-family check whose line holds a live-format
 * credential outside a test tree. `cache` is the run's source cache.
 */
function stampLiveFormat(check, family, module, cache) {
  const rel = String(check.file || '').replace(/\\/g, '/');
  if (family !== 'secrets' || module === 'secrets' || check.liveFormatCredential || !rel || !check.line || !cache) return;
  if (!memo.has(cache)) memo.set(cache, new Map());
  const byFile = memo.get(cache);
  if (!byFile.has(rel)) {
    const text = cache.read(rel);
    byFile.set(rel, text === null ? new Set() : liveFormatLines(text, rel));
  }
  if (byFile.get(rel).has(check.line) && !shared._isTestPath(rel)) check.liveFormatCredential = true;
}

module.exports = { SYNTHETIC_RUN_RE, pemHasKeyMaterial, isLiveFormat, hasLiveFormat, liveFormatLines, stampLiveFormat };
