'use strict';

/**
 * The build stamp: which version and commit this server is running, and
 * when it was built. One definition (Doctrine #4), imported by every
 * surface that reports it:
 *
 *   - `/api/platform-status` `version` / `commit` / `builtAt`
 *   - `/api/status` (public body) `version` / `commit`
 *   - the `/status` page and `/api/status/public` (public-status-collect.ts)
 *   - a web-scan result's `build` (`/api/web/scan`, and the `complete` event
 *     of `/api/web/scan/stream`; issue #661)
 *   - the admin build bar (admin-build-status.ts)
 *
 * Why one function and not five copies of the same expression (onboarding
 * PR 13, docs/onboarding-audit/05-synthesis.md §7): on 2026-10-08 the
 * platform-status route read `GIT_COMMIT` ONCE at module load while the
 * web-scan routes read it per call, and the live site reported two
 * different commits for the same deploy (`3d6650a8` vs `14d6696c`). A
 * report's provenance has to name the commit the status endpoint names.
 *
 * Read on EVERY call, never cached at module load. Precedence: an env var a
 * deploy platform injects wins (an empty or blank value counts as unset,
 * so it can never stamp a blank commit), then the git SHA the website's
 * `prebuild` bakes into `app/data/build-info.json`
 * (`scripts/generate-build-info.js`), then an explicit `'unknown'` /
 * `'dev'` rather than a silent falsy value.
 */

const buildInfo = require('../data/build-info.json');

/** A non-blank string, trimmed, or null. */
function present(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : null;
}

/**
 * @returns {{ version: string, commit: string, builtAt: string | null }}
 */
function buildStamp() {
  return {
    version: present(process.env.APP_VERSION) ?? present(buildInfo.version) ?? 'dev',
    commit: present(process.env.GIT_COMMIT) ?? present(buildInfo.commit) ?? 'unknown',
    builtAt: present(buildInfo.builtAt),
  };
}

/** The commit alone: what a scan result carries as `build`. */
function engineBuild() {
  return buildStamp().commit;
}

module.exports = { buildStamp, engineBuild };
