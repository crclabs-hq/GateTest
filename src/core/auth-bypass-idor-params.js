'use strict';
// auth-bypass:idor-shadow, route-parameter form: a handler takes the identity
// from `req.params` although the app keeps that key in its session.
const { collectSessionKeys, normaliseKey } = require('./ast-param-identity');

/** The app's session keys, collected on first use from `listFiles()`. */
function lazySessionKeys(listFiles) {
  let keys = null;
  return () => {
    if (keys === null) keys = collectSessionKeys(listFiles());
    return keys;
  };
}

/**
 * One finding per route-parameter identity hit whose key the app keeps in its
 * session and that carries no `idor-ok` mark. `sessionKeys` is called only
 * when there is at least one hit.
 */
function paramIdentityFindings(hits, sessionKeys, { lines, rel, honoured }) {
  const out = [];
  for (const hit of hits || []) {
    const lineIdx = hit.line - 1;
    if (!sessionKeys().has(normaliseKey(hit.key))) continue;
    if (honoured('idor-ok', /\bidor-ok\b/.test(lines[lineIdx] || '') || (lineIdx > 0 && /\bidor-ok\b/.test(lines[lineIdx - 1])))) continue;
    out.push({
      id: `auth-bypass:idor-shadow:${rel}:${hit.line}`,
      detail: {
        severity: 'error',
        message: `\`${hit.key}\` is taken from \`req.params\` and passed to \`${hit.callee}\`, and this handler never reads the session or \`req.user\` although the app keeps \`${hit.key}\` in its session — any caller can request any ${hit.key} (IDOR)`,
        file: rel,
        line: hit.line,
        fix: `Take \`${hit.key}\` from the session (\`req.session.${hit.key}\`), or verify the URL value equals the session identity (or the caller's permissions) before the lookup. Mark a reviewed exception with \`// idor-ok\`.`,
      },
    });
  }
  return out;
}

module.exports = { lazySessionKeys, paramIdentityFindings };
