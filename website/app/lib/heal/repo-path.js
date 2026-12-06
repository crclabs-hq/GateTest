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
 *      LAST `/website/`, else `src/` + the suffix after the LAST `/src/`
 *      (a CI runner prints engine frames as `/…/checkout/src/core/x.js`;
 *      rung a part 2) — an absolute path with neither infix is refused.
 *   3. Any other scheme prefix (`file://`, `node:`) is refused.
 *   4. A relative path: a leading `./` is dropped, `app/…` becomes
 *      `website/app/…`, a `…/website/…` infix takes the suffix after the
 *      last `/website/`.
 * Then the safety checks on the RESULT: no `..` segment, no control
 * character anywhere in the input, and it must start with `website/` or
 * `src/` — the only trees the surgeon may touch. Then DENYLIST (review of
 * PR 6958, N1): trees and files the surgeon must never propose edits to,
 * each with its reason, refused as `file path not allowed: <reason>`.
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
const SRC_INFIX = '/src/';

/** ASCII control characters (NUL … US, DEL) — none belongs in a repo path. */
const CONTROL_CHARACTER = /[\0-\x1f\x7f]/;

/**
 * The ONE denylist on the MAPPED path — one entry per rule, each with the
 * reason the refusal carries. `test` sees the path and its `/`-split
 * segments.
 */
const DENYLIST = Object.freeze([
  { reason: 'dependency tree (website/node_modules/)', test: (p) => p.startsWith('website/node_modules/') },
  { reason: 'build output (website/.next/)', test: (p) => p.startsWith('website/.next/') },
  { reason: 'git metadata (.git/)', test: (p, segs) => segs.includes('.git') },
  { reason: 'CI workflow definitions (.merjax/ / .gluecron/)', test: (p, segs) => segs.includes('.merjax') || segs.includes('.gluecron') }, // retired-ok: compatibility workflow directory
  { reason: 'environment file (.env*)', test: (p, segs) => segs.some((seg) => /^\.env(?:\..+)?$/.test(seg)) },
  { reason: 'package manifest (package.json / package-lock.json)', test: (p, segs) => ['package.json', 'package-lock.json'].includes(segs[segs.length - 1]) },
  {
    reason: 'the code that opens the surgeon\'s own PRs (gluecron-bridge.js / gluecron-client.ts)',
    test: (p) => p === 'src/core/gluecron-bridge.js' || p === 'website/app/lib/gluecron-client.ts',
  },
]);

function refuse(what) {
  return { ok: false, reason: `file path not safe: ${what}` };
}

function disallow(what) {
  return { ok: false, reason: `file path not allowed: ${what}` };
}

function afterLastWebsite(raw) {
  const idx = raw.lastIndexOf(WEBSITE_INFIX);
  return idx < 0 ? null : `website/${raw.slice(idx + WEBSITE_INFIX.length)}`;
}

function afterLastSrc(raw) {
  const idx = raw.lastIndexOf(SRC_INFIX);
  return idx < 0 ? null : `src/${raw.slice(idx + SRC_INFIX.length)}`;
}

function repoPathFor(file) {
  const raw = String(file || '').trim().replace(/\\/g, '/');
  if (!raw) return { ok: false, reason: 'the error carries no file path' };
  if (CONTROL_CHARACTER.test(raw)) return refuse('control character');

  let candidate;
  const layered = WEBPACK_LAYER.exec(raw);
  if (layered) {
    candidate = `website/${layered[1]}`;
  } else if (ABSOLUTE.test(raw)) {
    candidate = afterLastWebsite(raw) || afterLastSrc(raw);
    if (candidate === null) return refuse('absolute path outside the website and src trees');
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
  const denied = DENYLIST.find((d) => d.test(candidate, segments));
  if (denied) return disallow(denied.reason);
  return { ok: true, path: candidate };
}

module.exports = { repoPathFor, DENYLIST };
