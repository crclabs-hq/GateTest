'use strict';
/**
 * Connection-string masking and dev-default judgement, moved out of
 * src/modules/security.js unchanged (G11: a file over 500 lines must not grow).
 * Variable expansions are masked length-preservingly; a credential made only of
 * expansions, or a development default, is not a committed secret.
 */
const { connectionStringIsInert } = require('./secret-value-shape');

// ---------------------------------------------------------------------------
// Variable expansions are references, not committed credentials.
//
// docker-compose.yml carried
//     DATABASE_URL: postgresql://${POSTGRES_USER:-gatetest}:${POSTGRES_PASSWORD:-gatetest}@postgres:5432/…
// and the connection-string rule reported it as a hardcoded credential —
// twice, blocking the gate. There is no secret on that line: every credential
// component is a `${VAR:-default}` expansion. Commit ac138e92 had already
// tried to fix this by switching to that very syntax ("breaks the
// credential-URL regex", it said) — it did not, because the existing
// placeholder allow-list only recognises the bare `${VAR}` form. A mitigation
// that was never measured.
//
// The masks are LENGTH-PRESERVING so `match.index` still addresses the real
// line, and masking is applied to the line rather than skipping it, so a
// literal secret that merely shares a line with an expansion still fires.
// The final `\$NAME` alternative carries `\b(?!\s*=)` so it masks a bare
// expansion USED as a value (`DB_URL=$SECRET`, `redis://$USER:$PASS@h`) but
// not an identifier being ASSIGNED to (`$apiKey = "…"` — a `$`-prefixed
// variable name is a JS/Svelte convention, and masking it would hide the
// keyword the generic key/password rules match on).
//
// The `\b` is load-bearing, not decoration. With `(?!\s*=)` alone the engine
// simply backtracks: `$apiKey` fails the lookahead, so it retries `$apiKe`,
// which is followed by `y` and passes — masking six of the seven characters
// and hiding the keyword anyway. `\b` forces a whole identifier, so the
// alternative either matches all of it or none of it.
const INTERPOLATION_RE = /\$\{[^}\n]*\}|\{\{[^}\n]*\}\}|\$\([^)\n]*\)|%[A-Za-z_][A-Za-z0-9_]*%|\$[A-Za-z_][A-Za-z0-9_]*\b(?!\s*=)/g;
// U+0001 is not in any secret pattern's value character class, so a masked
// expansion cannot itself look like a key, token or quoted password. Only the
// connection-string rule's `[^:\s]+`/`[^@\s]+` userinfo classes admit it, and
// `credentialIsFullyExpanded` handles that case.
const INTERPOLATION_MASK = '\u0001';

function maskInterpolations(line) {
  return line.replace(INTERPOLATION_RE, (m) => INTERPOLATION_MASK.repeat(m.length));
}

/**
 * True when a matched `scheme://user:pass@host` has NOTHING literal in the
 * password position — i.e. the password is entirely a masked expansion.
 *
 * `postgresql://${U}:${P}@host`  → expanded, not a secret.
 * `postgresql://${U}:hunter2@host` → password is literal, still a secret.
 */
function credentialIsFullyExpanded(matchedText) {
  const schemeEnd = matchedText.indexOf('://');
  if (schemeEnd === -1) return false;
  // Userinfo cannot contain `@` (the pattern's own class forbids it), so the
  // FIRST `@` is the boundary — `lastIndexOf` would over-reach into a path.
  const at = matchedText.indexOf('@', schemeEnd + 3);
  if (at === -1) return false;
  const userinfo = matchedText.slice(schemeEnd + 3, at);
  const colon = userinfo.lastIndexOf(':');
  if (colon === -1) return false;
  const password = userinfo.slice(colon + 1);
  return password.length > 0 && !password.split('').some((c) => c !== INTERPOLATION_MASK);
}

/**
 * A connection string whose credential is a DEVELOPMENT DEFAULT, not a leak.
 *
 * prisma/prisma @ HEAD (2026-09-05) produced 12 `security:secret` findings,
 * every one of them this shape:
 *   postgres://postgres:postgres@127.0.0.1:5433/prisma        (CI service)
 *   postgresql://diamond:diamond@localhost:5432/diamond       (7 fixtures)
 *   DATABASE_URL="postgresql://user:password@localhost/mydb"  (init template)
 * Two shapes, both precise:
 *   1. The password IS a credential word — `password`, `secret`, `changeme`.
 *      Nobody's secret is the word "password" (the same principle the
 *      identifier-keyed label rule already applies). Host does not matter.
 *   2. Username and password are IDENTICAL and the host is not routable —
 *      loopback, `localhost`, or a single-label name (`db`, `postgres`: a
 *      docker-compose / k8s service). That is the default credential of a
 *      local container. `postgres:postgres@db.example.com` STILL fires:
 *      a default credential on a reachable host is worse, not better.
 * A distinct password on localhost (`admin:hunter2@localhost`) still fires —
 * it may be the same password the author uses everywhere.
 */
const PLACEHOLDER_PASSWORD_RE = /^(?:password|passwd|passwort|pwd|pass|secret|changeme|change_me|example|placeholder|x{3,})$/i;
const LOCAL_HOST_RE = /^(?:localhost|127(?:\.\d{1,3}){3}|0\.0\.0\.0|\[?::1\]?|host\.docker\.internal|[a-z0-9_-]+)$/i;

function connectionStringIsDevDefault(matchedText, line) {
  const schemeEnd = matchedText.indexOf('://');
  if (schemeEnd === -1) return false;
  const at = matchedText.indexOf('@', schemeEnd + 3);
  if (at === -1) return false;
  const userinfo = matchedText.slice(schemeEnd + 3, at);
  const colon = userinfo.lastIndexOf(':');
  if (colon === -1) return false;
  const user = userinfo.slice(0, colon);
  const password = userinfo.slice(colon + 1);
  if (!password) return false;
  if (PLACEHOLDER_PASSWORD_RE.test(password)) return true;
  // `.invalid` host / HTML-escaped `&lt;password&gt;`: src/core/secret-value-shape.js.
  if (connectionStringIsInert(matchedText, line)) return true;
  const host = matchedText.slice(at + 1).split(/[/:?#]/)[0];
  return user === password && LOCAL_HOST_RE.test(host);
}

module.exports = { maskInterpolations, credentialIsFullyExpanded, connectionStringIsDevDefault };
