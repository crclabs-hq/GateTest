'use strict';
/**
 * Sentry frame path → repository path: the ONE mapping (Doctrine #4), used
 * by the Sentry webhook when it stores an observed error and by the medic
 * surgeon rung when it fetches the file to patch. Follow-up to the
 * adversarial re-review of PR 6956 (comment 18f5cfaa, note H1/5).
 *
 * Mapping rules, explicit and bounded — in this order:
 *   1. `webpack-internal:///(<layer>)/./<rest>` (Next.js server frames; the
 *      layer is `rsc`, `ssr`, `app-pages-browser`, …) → `website/<rest>`.
 *   2. An absolute path (`/…` or `C:/…`) → `website/` + the suffix after the
 *      LAST `/website/`; an absolute path without `/website/` is refused.
 *   3. Any other scheme prefix (`file://`, `node:`) is refused.
 *   4. A relative path: a leading `./` is dropped, `app/…` becomes
 *      `website/app/…`, a `…/website/…` infix takes the suffix after the
 *      last `/website/`.
 * Then the safety checks on the RESULT: no `..` segment, no NUL, and it must
 * start with `website/` or `src/` — the only trees the surgeon may touch.
 *
 * A refusal never echoes the raw path: the reason is stored in heal_log
 * (target_json.fileRefused) and read by the PR body and the escalation
 * email, and a box path is not something those should carry.
 *
 * @returns {{ ok: true, path: string } | { ok: false, reason: string }}
 */

const WEBPACK_LAYER = /^webpack-internal:\/\/\/\([a-z0-9-]+\)\/\.\/(.+)$/i;
const ABSOLUTE = /^(?:\/|[a-z]:\/)/i;
const SCHEME = /^[a-z][a-z0-9+.-]*:/i;
const WEBSITE_INFIX = '/website/';

function refuse(what) {
  return { ok: false, reason: `file path not safe: ${what}` };
}

function afterLastWebsite(raw) {
  const idx = raw.lastIndexOf(WEBSITE_INFIX);
  return idx < 0 ? null : `website/${raw.slice(idx + WEBSITE_INFIX.length)}`;
}

function repoPathFor(file) {
  const raw = String(file || '').trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, reason: 'the error carries no file path' };
  if (raw.includes('\0')) return refuse('control character');

  let candidate;
  const layered = WEBPACK_LAYER.exec(raw);
  if (layered) {
    candidate = `website/${layered[1]}`;
  } else if (ABSOLUTE.test(raw)) {
    candidate = afterLastWebsite(raw);
    if (candidate === null) return refuse('absolute path outside the website tree');
  } else if (SCHEME.test(raw)) {
    return refuse('scheme prefix');
  } else {
    const rel = raw.replace(/^\.\//, '');
    candidate = afterLastWebsite(`/${rel}`) || (rel.startsWith('app/') ? `website/${rel}` : rel);
  }

  const segments = candidate.split('/');
  if (segments.some((seg) => seg === '..')) return refuse('parent segment');
  if (segments.some((seg) => seg === '' || seg === '.')) return refuse('empty or dot segment');
  if (!candidate.startsWith('website/') && !candidate.startsWith('src/')) return refuse('outside website/ or src/');
  return { ok: true, path: candidate };
}

module.exports = { repoPathFor };
