'use strict';
/**
 * Evidence predicates behind the 2026-11-24 holdout fixes to `security:secret`
 * and `security:open redirect risk` (src/modules/security.js). Each answers one
 * question from the finding's OWN text, never from a file name alone, and each
 * has a FIRES control beside it in tests/security-holdout-fps.test.js.
 */
const path = require('path');
const { isCredentialShaped, isPlaceholderValue } = require('./secret-value-shape');

const CREDENTIAL_TOKENS = new Set(['password', 'passwd', 'secret', 'token', 'key', 'pass', 'pwd']);

/** `incorrectEmailOrPassword` -> ['incorrect','email','or','password']; `RESET_PASSWORD` -> ['reset','password']. */
function nameTokens(name) {
  return String(name)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[^A-Za-z0-9]+|\s+/)
    .filter(Boolean)
    .map((t) => t.toLowerCase());
}

const camelOf = (upper) => upper.toLowerCase().replace(/_([a-z0-9])/g, (_m, c) => c.toUpperCase());

/** Another line within a few lines assigns the SAME literal to a slot that is not a credential (`email: 'x'`, `clientId: '1234567890'`). */
function siblingHasSameValue(lines, i, value) {
  const re = /^\s*['"]?([A-Za-z_$][\w$]*)['"]?\s*[:=]\s*(['"])([^'"]*)\2/;
  for (let k = Math.max(0, i - 4); k <= Math.min(lines.length - 1, i + 4); k++) {
    if (k === i) continue;
    const m = re.exec(lines[k]);
    if (m && m[3] === value && !nameTokens(m[1]).some((t) => CREDENTIAL_TOKENS.has(t))) return true;
  }
  return false;
}

/** The literal sits in an error map: under `errors:`/`details:` or as the argument of an `...Exception(`/`...Error(` call. */
function isInsideErrorMap(lines, i) {
  const indent = (l) => (l.match(/^\s*/) || [''])[0].length;
  const own = indent(lines[i] || '');
  for (let k = i - 1; k >= 0 && i - k < 12; k--) {
    const l = lines[k];
    if (!l.trim() || indent(l) >= own) continue;
    return /\b(?:errors?|details)\s*:\s*\{\s*$|\b\w*(?:Exception|Error)\s*\(\s*\{\s*$/.test(l);
  }
  return false;
}

/**
 * An error code or enum member, never a value handed to an auth parameter.
 * Two proofs, nothing looser: (a) an UPPER_SNAKE enum slot whose value is that
 * slot's own camelCase (`RESET_PASSWORD: 'resetPassword'`); (b) a camelCase,
 * letters-only value that repeats a credential word of the slot AND sits in an
 * error map or is repeated verbatim on a non-credential sibling
 * (`errors: { password: 'incorrectPassword' }`, `email: 'x', password: 'x'`).
 * `password: 'adminPassword'` and `token: 'bearerToken'` are neither and fire.
 */
function valueIsErrorCodeOfSlot(slotName, value, ctx) {
  if (!/^[a-z]+(?:[A-Z][a-z]+)+$/.test(value) || isCredentialShaped(value)) return false;
  if (/^[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)+$/.test(slotName) && camelOf(slotName) === value) return true;
  const slot = new Set(nameTokens(slotName).filter((t) => CREDENTIAL_TOKENS.has(t)));
  if (!nameTokens(value).some((t) => slot.has(t))) return false;
  return Boolean(ctx) && (isInsideErrorMap(ctx.lines, ctx.i) || siblingHasSameValue(ctx.lines, ctx.i, value));
}

/**
 * `1234567890`: a counting run of eight or more digits, quiet ONLY when the same
 * literal also fills a non-credential sibling (`clientId: '1234567890'`), which
 * proves it is dummy filler. `password: '12345678'` alone is a weak password.
 */
function isCountingDigits(value, ctx) {
  if (!/^\d{8,}$/.test(value)) return false;
  if (!('12345678901234567890'.includes(value) || '98765432109876543210'.includes(value))) return false;
  return Boolean(ctx) && siblingHasSameValue(ctx.lines, ctx.i, value);
}

/** A seed or fixture FILE or directory: whole path tokens (`seed.ts`, `db/seeds/`, `fixtures/`), never a substring. */
function isSeedOrFixturePath(relPath) {
  const p = String(relPath).replace(/\\/g, '/');
  const stem = path.posix.basename(p).replace(/\.[^.]+$/, '');
  const words = new Set(['seed', 'seeds', 'seeder', 'seeders', 'fixture', 'fixtures']);
  if (nameTokens(stem).some((t) => words.has(t))) return true;
  return p.split('/').slice(0, -1).some((seg) => words.has(seg.toLowerCase()));
}

/**
 * A structured-doc line (YAML / JSON) that sits under a key named `example` or
 * `examples` (OpenAPI/Swagger), or carries that key itself: documentation of a
 * response shape, authored as an example.
 */
function isDocExampleLine(lines, i) {
  const line = lines[i] || '';
  if (/["']?\bexamples?\b["']?\s*:/.test(line)) return true;
  const indent = (l) => (l.match(/^\s*/) || [''])[0].length;
  const own = indent(line);
  for (let k = i - 1; k >= 0 && i - k < 40; k--) {
    const l = lines[k];
    if (!l.trim() || /^\s*#/.test(l)) continue;
    if (indent(l) < own) return /^\s*["']?examples?["']?\s*:/.test(l);
  }
  return false;
}

/** The sanitiser guards an assignment names in the same file, e.g. `isSafeRedirect(v)`. */
const GUARD_NAME = '(?:is|check|validate|assert)[A-Za-z]*(?:Safe|Local|Relative|Internal)[A-Za-z]*(?:Redirect|Url|Path|Target)?|isSafe[A-Za-z]*|isLocal(?:Url|Path)[A-Za-z]*|isRelative(?:Url|Path)[A-Za-z]*';
const GUARD_NAME_RE = new RegExp(`^(?:${GUARD_NAME})$`);

function definesInFile(content, name) {
  return new RegExp(`(?:\\b(?:const|let|var)\\s+${name}\\s*=|\\bfunction\\s+${name}\\s*\\()`).test(content);
}

/**
 * Every `req.session.<prop> =` in `content`, with whether the value written is
 * provably same-origin: a plain literal, `req.originalUrl`, or a variable
 * tested by a guard defined in the SAME file, on the branch the guard opens.
 */
function sessionAssignments(content, prop) {
  const lines = content.split(/\r?\n/);
  const p = prop.replace(/\$/g, '\\$');
  // Every write counts, however the line is shaped: `=`, `||=`, `+=`, the
  // bracket form. A write whose right-hand side cannot be read is unsafe.
  const re = new RegExp(`\\breq\\.session\\.${p}\\s*[+\\-*/|&?]{0,3}=(?!=)\\s*([^;]*)|\\breq\\.session\\[\\s*['"]${p}['"]\\s*\\]\\s*[+\\-*/|&?]{0,3}=(?!=)`);
  const out = [];
  lines.forEach((line, i) => {
    const m = re.exec(line);
    if (!m) return;
    const plain = new RegExp(`\\breq\\.session\\.${p}\\s*=(?!=)`).test(line);
    out.push(plain && m[1] !== undefined ? assignmentIsSameOrigin(content, lines, i, m[1].trim()) : false);
  });
  return out;
}

function assignmentIsSameOrigin(content, lines, i, rhs) {
  if (/^(?:null|undefined|false|true|['"`][^'"`$\\]*['"`])$/.test(rhs)) return true;
  if (rhs === 'req.originalUrl') return true;
  if (!/^[A-Za-z_$][\w$]*$/.test(rhs)) return false;
  const guard = new RegExp(`\\bif\\s*\\(\\s*([A-Za-z_$][\\w$]*)\\s*\\(\\s*${rhs.replace(/\$/g, '\\$')}\\s*\\)\\s*\\)`);
  for (let k = i - 1; k >= 0 && i - k <= 6; k--) {
    if (/\belse\b/.test(lines[k])) return false;
    const g = guard.exec(lines[k]);
    if (g) return GUARD_NAME_RE.test(g[1]) && definesInFile(content, g[1]) && lines[k].trimEnd().endsWith('{');
  }
  return false;
}

/**
 * The argument of a `res.redirect(` call, when it is nothing but one of the
 * three same-origin-by-construction sources, optionally with a literal
 * fallback: `req.originalUrl`, or a session property the caller proves
 * (returned as `{ sessionProp }`). The Referer header is attacker-influenced and
 * is NOT here.
 */
function redirectSource(line) {
  const m = /res\.redirect\s*\(\s*(?:\d{3}\s*,\s*)?(req\.originalUrl|req\.session\.([A-Za-z_$][\w$]*))\s*(?:\|\|\s*(['"`])[^'"`$\\]*\3\s*)?\)/.exec(line);
  if (!m) return null;
  return m[2] ? { sessionProp: m[2] } : { safe: true };
}

/**
 * A write to the session this module cannot read, which makes every session
 * property unprovable: `Object.assign(req.session, …)`, a spread, a dynamic key,
 * an alias (`const { session } = req`, `s = req.session`), or `session.X =` on one.
 */
function hasUnreadableSessionWrite(content) {
  return /Object\.assign\s*\(\s*(?:req\.)?session\b|\.\.\.\s*(?:req\.)?session\b|\breq\.session\[\s*(?!['"])|\{[^}]*\bsession\b[^}]*\}\s*=\s*req\b|\b[A-Za-z_$][\w$]*\s*=\s*req\.session\s*[;,)\n]|(?<![\w.])session\.[A-Za-z_$][\w$]*\s*[+\-*/|&?]{0,3}=(?!=)|\breq\.session\s*=(?!=)/.test(content);
}

/**
 * `el.innerHTML = qr.createSvgTag(5)`: the markup is generated by the
 * qrcode-generator library from a numeric cell size, the receiver is built by
 * `qrcode(...)` in this file, and the argument list holds numbers only. The
 * payload the library encodes is data inside the SVG, never markup.
 */
function innerHtmlIsQrSvg(lines, at) {
  const own = lines[at] || '';
  const eq = own.indexOf('=', own.search(/innerHTML/));
  let rhs = eq === -1 ? '' : own.slice(eq + 1).trim();
  if (!rhs) rhs = (lines[at + 1] || '').trim();
  const m = /^([A-Za-z_$][\w$]*)\.(?:createSvgTag|createImgTag|createDataURL|createASCII)\s*\(\s*[\d\s,]*\)\s*;?$/.exec(rhs);
  if (!m) return false;
  return new RegExp(`\\b${m[1].replace(/\$/g, '\\$')}\\s*=\\s*qrcode\\s*\\(`).test(lines.join('\n'));
}

/**
 * One entry of a URL-parser test-vector table (WHATWG `urltestdata.json`): the
 * line is the object's own `"input"` or `"href"` member and the same object
 * carries the parsed `"protocol"` and `"pathname"` members. The URL is the
 * subject being parsed, not a connection anyone opens.
 */
function isUrlParserVector(lines, i) {
  if (!/^\s*"(?:input|href)"\s*:/.test(lines[i] || '')) return false;
  const near = lines.slice(Math.max(0, i - 14), i + 14).join('\n');
  return /"protocol"\s*:/.test(near) && /"pathname"\s*:/.test(near);
}

const ENV_SECRET_KEY_RE = /(?:SECRET|PASSWORD|PASSWD|PASSPHRASE|TOKEN|API_?KEY|PRIVATE_?KEY|CREDENTIAL|(?:^|_)PWD|(?:^|_)PASS)(?:_|$)/i;
const CHANGE_THIS_RE = /^change[-_ ]?(?:me|this|it)(?:[-_ ]?(?:now|please|later))?$/i;

/**
 * Does a `.env` body hold a value that could authenticate? A secret-named key
 * with a value that is not a stand-in (`changethis`, `changeme`, empty, a
 * `${VAR}` reference), any high-entropy value, or a URL carrying a real
 * password. A template of `changethis` placeholders and plain settings
 * (fastapi full-stack template) holds none.
 */
function envFileHoldsRealValues(content) {
  for (const raw of String(content).split(/\r?\n/)) {
    const m = /^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*?)\s*$/.exec(raw);
    if (!m) continue;
    const value = m[2].replace(/^(['"])(.*)\1$/, '$2');
    if (!value || CHANGE_THIS_RE.test(value) || isPlaceholderValue(value)) continue;
    const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^:/\s@]*(?::([^@\s]*))?@)?/i.exec(value);
    if (url) {
      // A URL is judged by its password slot alone: its length and mixed
      // characters are the shape of any URL, not of a key.
      if (url[1] && !CHANGE_THIS_RE.test(url[1]) && !isPlaceholderValue(url[1])) return true;
      continue;
    }
    if (isCredentialShaped(value)) return true;
    if (ENV_SECRET_KEY_RE.test(m[1])) return true;
  }
  return false;
}

/** `postgresql://user:${PW}@host/db` or `scheme://host`: a URL that carries no real password of its own. */
function envUrlCarriesNoPassword(value) {
  const url = /^[a-z][a-z0-9+.-]*:\/\/(?:[^:/\s@]*(?::([^@\s]*))?@)?/i.exec(String(value));
  return Boolean(url) && !(url[1] && !CHANGE_THIS_RE.test(url[1]) && !isPlaceholderValue(url[1]));
}

module.exports = {
  hasUnreadableSessionWrite,
  envUrlCarriesNoPassword,
  envFileHoldsRealValues,
  isUrlParserVector,
  innerHtmlIsQrSvg,
  nameTokens, valueIsErrorCodeOfSlot, isCountingDigits, isSeedOrFixturePath, isDocExampleLine,
  sessionAssignments, redirectSource,
};
