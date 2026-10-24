'use strict';
/**
 * The ONE rule for "this server is the Playwright fixture environment": the
 * site's own URL (NEXT_PUBLIC_BASE_URL) is localhost AND DATABASE_URL names a
 * host under the reserved `.invalid` TLD, which no real database can have
 * (docs/onboarding-audit/05-synthesis.md §7: fixtures, never live hosts).
 *
 * upstream-fakes.cjs switches its fake GitHub and database on by this rule;
 * e2e-env.ts mints the throwaway admin password by the same rule, so neither
 * ever applies to a real box. CommonJS so it loads the same way from the
 * `--require` preload, from Playwright's TypeScript config and from a plain
 * `node` (tests/e2e-ci-config.test.js) — and so FIXTURES_DIR is always this
 * directory: Node's own type-stripping loader treats e2e-env.ts as an ES
 * module, where __dirname is not what Playwright's CommonJS transform makes it.
 */

/**
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 */
function isFixtureServer(env) {
  try {
    const site = new URL(env.NEXT_PUBLIC_BASE_URL || '');
    const db = new URL(env.DATABASE_URL || '');
    return ['localhost', '127.0.0.1'].includes(site.hostname) && db.hostname.endsWith('.invalid');
  } catch {
    return false;
  }
}

/** The directory the fixture files live in (upstream-fakes.cjs beside this file). */
const FIXTURES_DIR = __dirname;

module.exports = { isFixtureServer, FIXTURES_DIR };
