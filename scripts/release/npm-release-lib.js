'use strict';

/**
 * The pure decisions behind `.gluecron/workflows/publish.yml`: is this run
 * allowed to publish, does the tag name the version package.json ships, is
 * the npm token present, what is `npm publish` asked to do, and what does an
 * npm failure mean for the owner. No processes, no network, no fs — the
 * runner (npm-release.js) does the I/O.
 *
 * Why it exists (2026-10-16): the only release path was
 * .github/workflows/publish.yml, which authenticates through npm's OIDC
 * trusted publishing. npm accepts OIDC only from GitHub Actions and GitLab
 * CI, and GitHub Actions stopped allocating runners for this repo on
 * 2026-10-08 (docs/ops/off-github.md). The Gluecron port authenticates with
 * a token held in Gluecron's repository secrets instead, and so cannot carry
 * `--provenance` — npm rejects provenance without a supported OIDC issuer.
 */

/**
 * The registry every command names explicitly. `--registry` is not a
 * guarantee against a project or global npmrc that sets `@gatetest:registry`
 * (npm prefers a scope's registry for a scoped package); the token is still
 * safe then, because the auth line below is scoped to //registry.npmjs.org/
 * and a redirected publish carries no credential and fails.
 */
const REGISTRY = 'https://registry.npmjs.org/';

/**
 * The one line of the npmrc a publish step writes. It names the environment
 * variable; npm expands `${NPM_TOKEN}` when it reads the file, so the token
 * value is never written to disk and never passed in argv.
 */
const NPMRC_AUTH_LINE = '//registry.npmjs.org/:_authToken=${NPM_TOKEN}';

/** vMAJOR.MINOR.PATCH with an optional pre-release suffix — semver's shape. */
const RELEASE_TAG_RE = /^v(\d+\.\d+\.\d+(?:-[0-9A-Za-z][0-9A-Za-z.-]*)?)$/;

const TAG_PREFIX = 'refs/tags/';

/**
 * A full release tag, or null. Only `refs/tags/vX.Y.Z[-pre]` counts: the
 * workflow's `v*` filter also admits the moving Action tag `v1`, because
 * Gluecron's ref glob has no character classes (Gluecron
 * src/lib/workflow-dag.ts refGlobMatch: `*`, `**`, `?` only), so the
 * GitHub filter `v[0-9]+.[0-9]+.[0-9]+` would never match there.
 * @param {string|undefined} ref
 * @returns {{ tag: string, version: string, prerelease: boolean } | null}
 */
function parseReleaseTag(ref) {
  if (typeof ref !== 'string' || !ref.startsWith(TAG_PREFIX)) return null;
  const tag = ref.slice(TAG_PREFIX.length);
  const m = RELEASE_TAG_RE.exec(tag);
  if (!m) return null;
  return { tag, version: m[1], prerelease: m[1].includes('-') };
}

/**
 * Gluecron's own event names for a run (Gluecron src/routes/workflows.tsx,
 * src/lib/workflow-rerun.ts, src/routes/api-v2.ts): a tag push is `push`; the
 * Actions page's Run button queues `manual` on the default branch with no
 * inputs and no ref picker; its Re-run button queues `rerun` with the
 * original ref (and the original inputs, if it had any); only the REST / MCP
 * dispatch is `workflow_dispatch`. Review of Gluecron #6518 (2026-10-17):
 * accepting only `push` and `workflow_dispatch` made the documented dry-run
 * proof and the documented re-run path REFUSED by the host's own names.
 *
 * What this run may do.
 *   push of a release tag                      -> publish
 *   workflow_dispatch, dry_run exactly "false" -> publish, on a release tag only
 *   workflow_dispatch, anything else           -> dry run (the safe default)
 *   manual (Run button: no inputs, default branch) -> dry run, always
 *   rerun on a tag ref, ANY dry_run input      -> publish on a release tag (a re-run of a tag
 *                                                 push; refused on a non-release tag)
 *   rerun on a branch, dry_run not "false"     -> dry run (a re-run of a manual run)
 *   rerun on a branch, dry_run "false"         -> refused (a real publish needs a release tag)
 * Everything else is refused with the reason. Measured 2026-11-06 (Gluecron run
 * 9ae1e470): Gluecron fills the workflow_dispatch input default (`dry_run: true`)
 * into a re-run, so a re-run of a tag push carries dry_run "true" and cannot be
 * told from a re-run of an API dry-run dispatch; the tag ref decides, and
 * `dryRunInput` is ignored for a rerun on a tag.
 * @param {{ eventName?: string, ref?: string, dryRunInput?: string }} ctx
 */
function decideMode({ eventName, ref, dryRunInput }) {
  const release = parseReleaseTag(ref);
  if (eventName === 'manual') return { ok: true, mode: 'dry-run', release };
  if (eventName === 'push' || (eventName === 'rerun' && ref && ref.startsWith(TAG_PREFIX))) {
    if (release) return { ok: true, mode: 'publish', release };
    return {
      ok: false,
      reason:
        `${ref || '(no ref)'} is not a release tag (vMAJOR.MINOR.PATCH[-pre]); nothing was published. ` +
        'The moving Action tag (v1) is advanced on the GitHub mirror, not pushed here — see docs/ops/off-github.md.',
    };
  }
  if (eventName === 'workflow_dispatch' || eventName === 'rerun') {
    if (String(dryRunInput ?? '').trim().toLowerCase() !== 'false') {
      return { ok: true, mode: 'dry-run', release };
    }
    if (release) return { ok: true, mode: 'publish', release };
    return {
      ok: false,
      reason:
        `A real publish (dry_run=false) needs a release tag ref; this run is on ${ref || '(no ref)'}. ` +
        'Push the tag instead, or run with dry_run=true.',
    };
  }
  return { ok: false, reason: `event "${eventName || '(none)'}" does not publish; only a tag push, a re-run or a manual run does` };
}

/**
 * @param {{ tag: string, version: string }} release
 * @param {string} pkgVersion package.json `version`
 */
function checkTagMatchesVersion(release, pkgVersion) {
  if (release.version === pkgVersion) return { ok: true };
  return {
    ok: false,
    reason:
      `Tag ${release.tag} (${release.version}) does not match package.json version (${pkgVersion}). ` +
      `Run: npm version ${release.version} --no-git-tag-version, commit, then re-tag.`,
  };
}

/**
 * Gluecron leaves a missing secret as the literal `${{ secrets.NAME }}` text
 * (Gluecron src/lib/workflow-secrets.ts), so that counts as unset too.
 * @param {string|undefined} raw
 * @returns {'set'|'unset'}
 */
function tokenState(raw) {
  if (typeof raw !== 'string') return 'unset';
  const v = raw.trim();
  if (v === '' || v.startsWith('${{')) return 'unset';
  return 'set';
}

/**
 * argv for `npm publish`. Never `--provenance` (see the header). The registry
 * is named explicitly: the private npmrc replaces only the USER config, so a
 * global or project npmrc on the shared runner (Gluecron hosts its own npm
 * registry) could otherwise send the tarball elsewhere. A pre-release goes to
 * the `next` dist-tag: without `--tag`, npm points `latest` — what every bare
 * `npx @gatetest/cli` resolves — at it.
 * @param {{ dryRun: boolean, prerelease: boolean }} opts
 */
function publishArgs({ dryRun, prerelease }) {
  const args = ['publish', '--access', 'public', '--registry', REGISTRY];
  if (prerelease) args.push('--tag', 'next');
  if (dryRun) args.push('--dry-run');
  return args;
}

const FAILURE_CLASSES = [
  {
    code: 'EOTP',
    re: /\bEOTP\b/,
    advice:
      'npm asked for a one-time password: the token does not bypass two-factor authentication. ' +
      'Create a granular access token with "Bypass two-factor authentication" ticked (docs/ops/off-github.md, "npm releases").',
  },
  {
    code: 'E401',
    re: /\b(E401|ENEEDAUTH)\b/,
    advice: 'npm rejected the token (expired, revoked or mistyped). Create a new one and replace NPM_TOKEN in Gluecron secrets.',
  },
  {
    code: 'E403',
    re: /\bE403\b/,
    advice:
      'The token is valid but may not publish this package: give it read and write on @gatetest/cli and @gatetest/mcp-server, ' +
      'and make sure the package\'s Publishing access setting does not disallow tokens.',
  },
];

/** @param {string} stderr */
function classifyNpmFailure(stderr) {
  const text = String(stderr || '');
  for (const c of FAILURE_CLASSES) if (c.re.test(text)) return { code: c.code, advice: c.advice };
  return { code: 'other', advice: 'See npm\'s output above.' };
}

/** 0 for a state that is a pass or an honest "not checked"; 1 otherwise. */
function exitCodeFor(state) {
  return ['ok', 'published', 'already-on-npm', 'dry-run', 'not-checked'].includes(state) ? 0 : 1;
}

module.exports = {
  REGISTRY,
  NPMRC_AUTH_LINE,
  RELEASE_TAG_RE,
  parseReleaseTag,
  decideMode,
  checkTagMatchesVersion,
  tokenState,
  publishArgs,
  classifyNpmFailure,
  exitCodeFor,
};
