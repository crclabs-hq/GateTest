'use strict';

/**
 * Is the TypeScript parser resolvable? One definition, three readers: the AST/CFG prover (a `.ts` file
 * it cannot parse is NOT CHECKED with this reason), the tech-dd pack (carries the reason into its
 * notChecked list, so a verdict never reads PASSED while .ts went unparsed) and `gatetest doctor`.
 *
 * `typescript` is an optional peer (about 23 MB, one feature), so a missing parser is a stated gap with
 * the fix in the message, never a silent skip.
 */

const TYPESCRIPT_MISSING_REASON = 'TypeScript files not analysed: install typescript (npm i -D typescript)';

/** `resolve` is injectable for tests; the default is this package's own module resolution. */
function typescriptStatus(resolve = require.resolve) {
  try {
    return { available: true, path: resolve('typescript'), reason: null };
  } catch {
    return { available: false, path: null, reason: TYPESCRIPT_MISSING_REASON };
  }
}

module.exports = { TYPESCRIPT_MISSING_REASON, typescriptStatus };
