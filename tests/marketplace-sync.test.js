/**
 * The Marketplace listing, the install page, and the live App must describe the
 * SAME product as the shipped code.
 *
 * Craig's rule, 2026-08-05: "whatever we do we have to be in sync with the
 * website and our github marketplace listing and marketplace app."
 * `tests/module-count-sync.test.js` already enforces that rule for the module
 * count. This file enforces it for everything else a GitHub reviewer opens.
 *
 * ── Why a test and not a checklist ──────────────────────────────────────────
 * On 2026-08-05 all three surfaces disagreed about `Contents`, and had for long
 * enough that nobody knew which was right. The install page said `Read`. The
 * listing said `Read`. The preflight script asserted `write`. The engine
 * settles it: the App-installed path in `/api/scan/fix` pushes an auto-fix
 * branch, so GitHub asks the installing user for write access to code — our
 * copy was promising LESS than the install prompt requests, which is the exact
 * disclosure mismatch a Marketplace reviewer audits. The listing had also
 * carried a note for weeks asking a human to go resolve the contradiction.
 *
 * A note asking someone to check is not enforcement. This is.
 *
 * ── The direction drift actually travels ────────────────────────────────────
 * The highest-value assertion here is `every GitHub endpoint the shipped code
 * calls is a scope we declare, an app-level endpoint, or a registered non-App
 * call`. Copy going stale is the symptom; code quietly gaining an
 * API call that needs a scope nobody disclosed is the cause. That one fails
 * BEFORE the App 403s in a customer's repo.
 *
 * ── Known limit: what this scan cannot see ──────────────────────────────────
 * It reads call SITES by their written form (see the FORM_* patterns). A path
 * assembled by string concatenation (`'/repos/' + r + '/hooks'`), a path held
 * in a variable that is passed to a helper elsewhere, or a call built from
 * parts in another module is invisible to it, and so is a file that never
 * names the host, its constant or a request helper (EXTRA_FILES and
 * PATH_VAR_FILES list the ones found by hand). A green run proves "every call
 * written in a recognised form is accounted for", not "the code makes no other
 * GitHub call". Write new calls in a recognised form (template literal
 * through githubApi / githubRequest / githubFetch, or a literal URL) so they
 * are inside the net.
 */

const { describe, it } = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');

const {
  APP_PERMISSIONS,
  WEBHOOK_EVENTS,
  APP_SLUG,
  APP_ID,
  permission,
  scopeForRequest,
  isAppLevelRequest,
  satisfies,
  permissionTableRows,
} = require('../src/core/github-app-permissions.js');
const { siteUrl } = require('../src/core/site-url.js');

const REPO = path.join(__dirname, '..');
const read = (rel) => fs.readFileSync(path.join(REPO, rel), 'utf8').replace(/\r\n?/g, '\n');

const LISTING = 'integrations/marketplace/listing.md';
const SETUP_PAGE = 'website/app/github/setup/page.tsx';
const PREFLIGHT = 'scripts/marketplace-preflight.js';

/**
 * Where GitHub REST calls can live. Every non-test source file under these
 * roots that mentions the GitHub API is scanned — discovered, not listed, so a
 * new file that starts calling GitHub is inside the net the day it lands.
 *
 * (Until 2026-10-27 this test read ONE file, `src/core/github-bridge.js`, so
 * the `access_tokens` mint in `src/app-server.js` and `website/app/lib/
 * github-app.ts`, the statuses / contents / comments calls in
 * `website/app/lib/github-callback.js` and `suppression-command.js`, and the
 * workflow dispatch in `website/app/api/scan/ci-fix/route.ts` were all outside
 * the proof that "every endpoint we call is a scope we declare".)
 */
const WALK_ROOTS = ['src', 'bin', 'lib', 'website/app', 'packages'];
const SKIP_DIRS = new Set([
  'node_modules', '.next', 'tests', '__tests__', 'test', 'fixtures', 'dist', 'build', '.git',
]);
/**
 * Files that call GitHub through an injected transport and so never write the
 * host name: lib/pr-comment.js builds `request('GET', `${base}/issues/...`)`
 * for both GitHub and Gluecron. Listed because no marker can find them.
 */
const EXTRA_FILES = ['lib/pr-comment.js'];
/**
 * Files that build the REST path in a `const path = `/repos/...`` variable and
 * hand it to a shared fetch helper, so the call site itself names no path.
 * Scanned for that one form, and only in these files (the same line in a
 * random file is not a GitHub call). website/app/testing/arena-fetch.ts reads
 * the public arena repo's PR list through `githubGetWithAnonymousFallback`
 * (website/app/lib/gluecron-client.ts) with a PAT or no token.
 */
const PATH_VAR_FILES = ['website/app/testing/arena-fetch.ts'];
const FORM_PATH_VAR = /\bconst path\s*=\s*`(\/[^`]+)`/g;
/** A file is a GitHub caller when it names the host, its URL constant, or a request helper. */
const GITHUB_MARKER = /api\.github\.com|\bGITHUB_API\b|\bGH_API\b|\b(?:githubApi|githubRequest|githubFetch)\(|\b(?:\w*[Gg]ithub\w*)\(\s*['"`](?:GET|POST|PATCH|PUT|DELETE)['"`]\s*,\s*[`'"]\/(?:repos|user|orgs|users|app)\//;
const METHOD = '(GET|POST|PATCH|PUT|DELETE)';

/** Call forms. Each yields `{ method, apiPath }`; `shapeOf` makes paths comparable. */
// The callee may be an injected or wrapped function (`deps.githubApi(`, `ghFetch(`, `userGithub(`): any
// name containing github/Api, and the token argument is captured so a call made with a USER token
// cannot hide behind an installation scope that happens to match its path.
const FORM_HELPER = new RegExp(
  `\\b(?:githubApi|_api|_req|request|\\w*[Gg]ithub\\w*)\\(\\s*['"\`]${METHOD}['"\`]\\s*,\\s*[\`'"]([^\`'"]+)[\`'"]\\s*(?:,\\s*([^,)\\s]+))?`, 'g');
const USER_TOKEN_ARG = /\b(?:user(?:Access)?Token|oauthToken|sessionToken|session\.a)\b/i;
const FORM_TOKEN_FIRST = new RegExp(
  `\\bgithubRequest\\(\\s*\\w+\\s*,\\s*['"\`]${METHOD}['"\`]\\s*,\\s*[\`'"]([^\`'"]+)[\`'"]`, 'g');
const FORM_URL = /(?:https:\/\/api\.github\.com|\$\{(?:GITHUB_API|GH_API)\})(\/[^`'"\s]*)/g;
const FORM_GET_HELPER = /\bgithubFetch\(\s*([`'"])(\/[^`'"]*)\1/g;
const FORM_URLPATH = /\burlPath\s*=\s*`(\/[^`]+)`/g;
const FORM_REQUEST_PATH = /\bpath:\s*[`'"](\/[^`'"]*)[`'"]/g;
const METHOD_OPTION = new RegExp(`\\bmethod:\\s*['"\`]${METHOD}['"\`]`);

/**
 * Strip `${...}` interpolation so paths compare structurally, and normalise
 * the three spellings of the same repo path the code uses:
 *   - `/repos/${fullName}/x` (one variable holding "owner/repo") -> two segments;
 *   - `${base}/issues/..` (pr-comment's repo base) -> `/repos/{x}/{x}/issues/..`;
 *   - `/api/v2|v3/...` (Gluecron / GHES spelling of the same REST path).
 */
function shapeOf(p) {
  let s = p.replace(/\$\{[^}]*\}/g, '{x}').split('?')[0];
  s = s.replace(/^\/api\/v\d+(?=\/)/, '');
  s = s.replace(/^\{x\}(?=\/)/, '/repos/{x}/{x}');
  return s.replace(/^\/repos\/\{x\}(?=\/(?!\{x\})|$)/, '/repos/{x}/{x}');
}

/** Blank whole-line comments, keeping line numbers, so prose cannot look like a call. */
function withoutCommentLines(src) {
  return src.split('\n').map((l) => (/^\s*(\/\/|\*|\/\*)/.test(l) ? '' : l)).join('\n');
}

/** Every GitHub REST call in one file's source. */
function extractCalls(file, rawSource) {
  const src = withoutCommentLines(rawSource.replace(/\r\n?/g, '\n'));
  const lineAt = (i) => src.slice(0, i).split('\n').length;
  const calls = [];
  const add = (index, method, apiPath, form, tokenArg = '') => {
    calls.push({ file, line: lineAt(index), method, apiPath: shapeOf(apiPath), form, tokenArg });
  };
  for (const m of src.matchAll(FORM_HELPER)) add(m.index, m[1], m[2], 'helper', m[3] || '');
  for (const m of src.matchAll(FORM_TOKEN_FIRST)) add(m.index, m[1], m[2], 'helper');
  for (const m of src.matchAll(FORM_URL)) {
    // The method sits in the options object that follows the URL. Look from the
    // end of the URL to the next URL (or 600 chars); GET if none is named. A
    // neighbour's `method:` can only over-state the need (write), never hide one.
    const from = m.index + m[0].length;
    const rest = src.slice(from, from + 600);
    const next = rest.search(/api\.github\.com|\$\{(?:GITHUB_API|GH_API)\}/);
    const opt = METHOD_OPTION.exec(next < 0 ? rest : rest.slice(0, next));
    add(m.index, opt ? opt[1] : 'GET', m[1], 'url');
  }
  for (const m of src.matchAll(FORM_GET_HELPER)) add(m.index, 'GET', m[2], 'githubFetch');
  for (const m of src.matchAll(FORM_URLPATH)) add(m.index, 'GET', m[1], 'urlPath');
  for (const m of src.matchAll(FORM_REQUEST_PATH)) {
    // node:https options: only the `path:` that follows `hostname: 'api.github.com'`
    // (admin-callback.js also posts to github.com/login/oauth, which is not REST).
    if (!/hostname:\s*['"]api\.github\.com['"]/.test(src.slice(Math.max(0, m.index - 150), m.index))) continue;
    const opt = METHOD_OPTION.exec(src.slice(m.index, m.index + 200));
    add(m.index, opt ? opt[1] : 'GET', m[1], 'node-https');
  }
  if (PATH_VAR_FILES.includes(file)) {
    for (const m of src.matchAll(FORM_PATH_VAR)) add(m.index, 'GET', m[1], 'path-var');
  }
  return calls;
}

function walkSources(dir, out) {
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
  for (const e of entries) {
    const full = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name)) walkSources(full, out);
    } else if (/\.(js|cjs|mjs|ts|tsx)$/.test(e.name) && !/\.test\.|\.d\.ts$/.test(e.name)) {
      out.push(path.relative(REPO, full).split(path.sep).join('/'));
    }
  }
}

/** Files scanned, and the calls found in them. */
function scanRepo() {
  const files = [];
  for (const root of WALK_ROOTS) walkSources(path.join(REPO, root), files);
  const calls = [];
  const callers = [];
  const noCalls = [];
  for (const file of files) {
    const src = read(file);
    if (!GITHUB_MARKER.test(withoutCommentLines(src)) && !EXTRA_FILES.includes(file) && !PATH_VAR_FILES.includes(file)) continue;
    callers.push(file);
    const found = extractCalls(file, src);
    if (found.length === 0) noCalls.push(file);
    calls.push(...found);
  }
  return { callers, calls, noCalls };
}

/**
 * Calls made with a token that is NOT a GitHub App installation token, so no
 * App permission governs them: an operator PAT (`GATETEST_GITHUB_TOKEN`), a
 * signed-in user's OAuth token, a CI job token, or no token at all. They are
 * listed file by file and call by call — a new call in one of these files
 * still fails until someone says which token it carries.
 */
const NON_INSTALLATION_CALLS = {
  'src/core/github-bridge.js': { token: 'PAT / OAuth identity probe (an installation token is refused it)', calls: ['GET /user'] },
  'lib/pr-comment.js': { token: 'comment-author probe; an installation token is refused it and posts as the bot', calls: ['GET /user'] },
  'src/core/ci-doctor/diagnose.js': { token: 'caller-supplied / operator PAT or none', calls: ['GET /repos/{x}/{x}/actions/runs'] },
  'src/core/ci-doctor/github-actions-fetcher.js': {
    token: 'caller-supplied / operator PAT or none',
    calls: ['GET /repos/{x}/{x}/actions/runs/{x}', 'GET /repos/{x}/{x}/actions/runs/{x}/jobs', 'GET /repos/{x}/{x}/actions/jobs/{x}/logs'],
  },
  'lib/github-runs.js': {
    token: 'replay CLI: caller PAT or none',
    calls: ['GET /repos/{x}/{x}/actions/runs/{x}', 'GET /repos/{x}/{x}/actions/runs/{x}/jobs', 'GET /repos/{x}/{x}/actions/jobs/{x}/logs'],
  },
  'website/app/api/scan/ci-fix/route.ts': {
    token: 'operator token only (GITHUB_TOKEN / GATETEST_GITHUB_TOKEN); dispatches the workflow on GateTest\'s own repo, never an App installation token (D-AR)',
    calls: ['POST /repos/{x}/{x}/actions/workflows/{x}/dispatches'],
  },
  'website/app/lib/repo-ownership.js': {
    token: "the signed-in customer's own OAuth user token: GET /repos/{owner}/{repo} shows their admin/push permission (host proof of repository ownership)",
    calls: ['GET /repos/{x}/{x}'],
  },
  'website/app/lib/installation-claim.js': {
    token: "the signed-in customer's own OAuth user token: GitHub lists only the installations that user can access (tenant proof for /api/github/callback)",
    calls: ['GET /user/installations'],
  },
  'website/app/api/admin/github-profiles/route.ts': { token: 'admin-pasted PAT', calls: ['GET /user'] },
  'website/app/api/admin/repos/route.ts': {
    token: 'operator PAT (getBestGitHubToken)',
    calls: ['GET /user/repos', 'GET /user/orgs', 'GET /orgs/{x}/repos', 'GET /repos/{x}/{x}/actions/runs'],
  },
  'website/app/api/admin/triage/pipeline/route.ts': {
    token: 'operator PAT (getBestGitHubToken)',
    calls: [
      'GET /repos/{x}/{x}/actions/runs', 'GET /repos/{x}/{x}/actions/runs/{x}/jobs',
      // `/deployments/{id}/statuses` is deployments:read, not commit statuses
      // (PATH_SCOPES excludes it), and this route only ever carries an admin PAT.
      'GET /repos/{x}/{x}/deployments', 'GET /repos/{x}/{x}/deployments/{x}/statuses',
      'GET /repos/{x}/{x}/compare/{x}...{x}',
    ],
  },
  'website/app/api/auth/callback/route.ts': { token: "signed-in user's OAuth token", calls: ['GET /user', 'GET /user/emails'] },
  'website/app/api/github/admin-callback/route.ts': { token: "admin's OAuth token", calls: ['GET /user'] },
  'website/app/api/scan/fix/route.ts': { token: 'no token (public release list)', calls: ['GET /repos/{x}/{x}/releases'] },
  'website/app/api/scan/fleet/route.ts': { token: 'operator PAT (admin callers only)', calls: ['GET /users/{x}/repos'] },
};

/**
 * Installation-scoped calls the code makes that NO declared scope covers.
 *
 * This is not a way to declare them. Each entry is an open disclosure gap that
 * needs Craig: the App's permissions live on github.com and cannot be changed
 * from this repo (CLAUDE.md, Sync Rule, surface 4). Pinned here so the test is
 * green only while the gap is exactly this one; it fails when the gap is
 * closed (delete the entry) or when a second one appears (it is not listed).
 *
 * Empty since decision D-AR (Craig 2026-10-28, "lets go with 1 & 2"): the
 * three ai-ci-fixer-core reads of a customer's run, jobs and logs are declared
 * as `actions: read` in APP_PERMISSIONS (granting it on the live App is
 * Craig's step, docs/marketplace/CRAIG-PRE-SUBMIT-CHECKLIST.md), and the ci-fix
 * dispatch on GateTest's own repo is an operator-token call, registered in
 * NON_INSTALLATION_CALLS.
 */
const KNOWN_UNDECLARED = {};

/** Files that name the GitHub API without calling its REST endpoints, and why. */
const NO_CALL_FILES = {
  'website/app/lib/csp.js': 'names api.github.com in connect-src; no request is made',
  'src/core/host-bridge-issues.js': 'names api.github.com only to route issue escalation to Merjax/Gluecron host bridge; GitHub calls are rejected or delegated',
};

/** Classify one call. `unknown` and `undeclared-scope` are the failures. */
function classify(call) {
  const { file, method, apiPath } = call;
  if (USER_TOKEN_ARG.test(call.tokenArg || '')) {
    const reg = NON_INSTALLATION_CALLS[file];
    return reg && reg.calls.includes(`${method} ${apiPath}`)
      ? { kind: 'non-installation' }
      : { kind: 'unknown', detail: `made with a user token (${call.tokenArg}): no installation scope governs it, so it must be registered in NON_INSTALLATION_CALLS with its token provenance` };
  }
  if (isAppLevelRequest(method, apiPath)) return { kind: 'app-level' };
  const required = scopeForRequest(method, apiPath);
  if (required) {
    const declared = permission(required.key);
    if (!declared) return { kind: 'undeclared-scope', required, detail: `needs '${required.key}', which APP_PERMISSIONS does not declare` };
    if (!satisfies(declared.level, required.level)) {
      return {
        kind: 'undeclared-scope', required,
        detail: `needs ${required.key}:${required.level}, but APP_PERMISSIONS declares ${required.key}:${declared.level}`,
      };
    }
    return { kind: 'scoped', required };
  }
  const id = `${method} ${apiPath}`;
  if (NON_INSTALLATION_CALLS[file] && NON_INSTALLATION_CALLS[file].calls.includes(id)) return { kind: 'non-installation' };
  if (KNOWN_UNDECLARED[file] && KNOWN_UNDECLARED[file].calls.includes(id)) return { kind: 'known-undeclared' };
  return { kind: 'unknown', detail: 'no scope rule matches, it is not an app-level endpoint, and it is not registered' };
}

const where = (c) => `${c.file}:${c.line} — ${c.method} ${c.apiPath}`;

describe('marketplace sync — code, listing, install page, and App agree', () => {
  describe('the declared scopes cover what the code actually calls', () => {
    const { callers, calls, noCalls } = scanRepo();
    const classified = calls.map((c) => ({ call: c, ...classify(c) }));

    it('finds real call sites in many files — the scan is not vacuous', () => {
      // Without this, a rename of a helper would silently make every assertion
      // below pass by matching nothing.
      const bridge = calls.filter((c) => c.file === 'src/core/github-bridge.js');
      assert.ok(
        bridge.length > 10,
        `expected to find the bridge's GitHub calls; found ${bridge.length}. Did the request helper get renamed? Update the call forms.`,
      );
      assert.ok(calls.length > 60, `expected the whole repo's GitHub calls; found ${calls.length}.`);
      for (const f of ['src/app-server.js', 'website/app/lib/github-app.ts', 'website/app/lib/github-callback.js',
        'website/app/lib/suppression-command.js', 'website/app/api/github/callback/route.ts', 'lib/pr-comment.js',
        'website/app/testing/arena-fetch.ts', 'lib/ai-ci-fixer-core.js']) {
        assert.ok(callers.includes(f) && calls.some((c) => c.file === f), `${f} was not scanned or yielded no call.`);
      }
    });

    it('every GitHub call in every scanned file is declared, app-level, or registered', () => {
      const bad = classified.filter((x) => x.kind === 'unknown' || x.kind === 'undeclared-scope')
        .map((x) => `${where(x.call)} — ${x.detail}`);
      assert.deepStrictEqual(
        bad, [],
        'The code calls a GitHub endpoint nothing accounts for. Installation-scoped: add or raise the scope in '
        + 'src/core/github-app-permissions.js and grant it on the live App (a disclosure change — Craig). '
        + 'App-level (JWT, no permission): add it to APP_LEVEL_ENDPOINTS there. Made with a PAT / OAuth / CI '
        + 'token: register it in NON_INSTALLATION_CALLS above with the token it carries. '
        + 'This does not fail in CI — a missing scope fails as a 403 in a customer\'s repo, after they installed us.',
      );
    });

    it('files that name the GitHub API but yield no call are accounted for', () => {
      const stray = noCalls.filter((f) => !NO_CALL_FILES[f]);
      assert.deepStrictEqual(
        stray, [],
        'These files name api.github.com (or its constant) but the scan found no call in them, so a call form is '
        + 'unrecognised or the file is host-only. Teach extractCalls the form, or list it in NO_CALL_FILES with the reason.',
      );
      const gone = Object.keys(NO_CALL_FILES).filter((f) => !noCalls.includes(f));
      assert.deepStrictEqual(gone, [], 'NO_CALL_FILES lists a file that now has calls or no longer names the API — delete the entry.');
    });

    it('every registered exception still matches a real call', () => {
      // Registry entries that outlive their call are how an allowlist turns into
      // a hiding place: the next call to that path would pass unseen.
      const live = new Set(calls.map((c) => `${c.file} ${c.method} ${c.apiPath}`));
      const stale = [];
      for (const [reg, name] of [[NON_INSTALLATION_CALLS, 'NON_INSTALLATION_CALLS'], [KNOWN_UNDECLARED, 'KNOWN_UNDECLARED']]) {
        for (const [file, entry] of Object.entries(reg)) {
          for (const id of entry.calls) if (!live.has(`${file} ${id}`)) stale.push(`${name}: ${file} ${id}`);
        }
      }
      assert.deepStrictEqual(stale, [], 'These registry entries match no call in the code. Delete them.');
    });

    it('the open undeclared-scope gaps are exactly the ones Craig has been told about', () => {
      // No line numbers: an unrelated edit above a call must not fail this.
      const open = classified.filter((x) => x.kind === 'known-undeclared')
        .map((x) => `${x.call.file} — ${x.call.method} ${x.call.apiPath}`).sort();
      assert.deepStrictEqual(
        open,
        [],
        'The set of installation-scoped calls that no declared scope covers changed. If one was closed (declared on the live '
        + 'App and in APP_PERMISSIONS, or removed), delete it from KNOWN_UNDECLARED. If a new one appeared, it is a '
        + 'disclosure change: report it, do not list it here.',
      );
    });

    it('declares no scope the code does not use', () => {
      // Over-broad scope is its own rejection risk: reviewers ask why a code
      // quality tool wants permissions it never exercises.
      const used = new Set(classified.filter((x) => x.kind === 'scoped').map((x) => x.required.key));
      const unused = APP_PERMISSIONS.map((p) => p.key).filter((k) => !used.has(k));
      assert.deepStrictEqual(
        unused, [],
        'Scope declared but never called — drop it rather than ask a reviewer to justify it.',
      );
    });

    describe('controls — the scan sees new files and new call forms', () => {
      const fixture = (file, src) => extractCalls(file, src).map((c) => ({ call: c, ...classify(c) }));

      it('positive control: an undeclared installation-scoped call in a NEW file is flagged by file and line', () => {
        const [hit] = fixture(
          'website/app/lib/brand-new-feature.ts',
          "const a = 1;\nawait githubApi('POST', `/repos/${o}/${r}/hooks`, token);\n",
        );
        assert.strictEqual(hit.kind, 'unknown');
        assert.strictEqual(where(hit.call), 'website/app/lib/brand-new-feature.ts:2 — POST /repos/{x}/{x}/hooks');
      });

      it('positive control: a write call against a read-only declared scope is flagged', () => {
        const [hit] = fixture('src/new.js', "await githubApi('PATCH', `/repos/${o}/${r}`, token, {});");
        assert.strictEqual(hit.kind, 'undeclared-scope');
        assert.match(hit.detail, /metadata:write/);
      });

      it('positive control: a URL-literal call outside the helper forms is flagged, with its method read from the options', () => {
        const [hit] = fixture(
          'website/app/lib/other.ts',
          'const r = await fetch(`https://api.github.com/repos/${o}/${r}/deployments`, {\n  method: "POST",\n});',
        );
        assert.strictEqual(hit.call.method, 'POST');
        assert.strictEqual(hit.kind, 'unknown');
      });

      it('control: declared, app-level and registered idioms stay quiet', () => {
        const quiet = [
          ...fixture('a.ts', 'await githubApi("POST", `/app/installations/${id}/access_tokens`, jwt);'),
          ...fixture('a.ts', "await githubApi('GET', `/repos/${o}/${r}/installation`, jwt);"),
          ...fixture('a.js', "fetch(`${GITHUB_API}/repos/${o}/${r}/statuses/${sha}`, { method: 'POST' });"),
          ...fixture('a.js', "await githubFetch(`/repos/${o}/${r}/issues`, t);"),
          ...fixture('lib/pr-comment.js', "await request('GET', '/api/v3/user');"),
        ];
        assert.strictEqual(quiet.length, 5);
        assert.deepStrictEqual(quiet.map((x) => x.kind), ['app-level', 'app-level', 'scoped', 'scoped', 'non-installation']);
      });

      it('control: the same path is quiet in a registered file and loud in an unregistered one', () => {
        const src = "await githubFetch(`/repos/${o}/${r}/deployments`, t);";
        assert.strictEqual(fixture('website/app/api/admin/triage/pipeline/route.ts', src)[0].kind, 'non-installation');
        assert.strictEqual(fixture('website/app/api/admin/new-route.ts', src)[0].kind, 'unknown');
      });

      it('positive control: the arena PR list (path held in a variable) is scanned and covered', () => {
        const [hit] = fixture('website/app/testing/arena-fetch.ts',
          "const token = t();\nconst path = `/repos/${repo}/pulls?state=all&per_page=100`;\n");
        assert.strictEqual(hit.call.apiPath, '/repos/{x}/{x}/pulls');
        assert.strictEqual(hit.kind, 'scoped');
        assert.strictEqual(hit.required.key, 'pull_requests');
        // the form is limited to the listed files
        assert.deepStrictEqual(extractCalls('website/app/lib/other.ts', 'const path = `/repos/${r}/hooks`;'), []);
      });

      it('control: a deployment status is not a commit status; a commit status still is', () => {
        const dep = fixture('website/app/api/admin/new-route.ts', "await githubFetch(`/repos/${o}/${r}/deployments/${id}/statuses`, t);")[0];
        assert.notStrictEqual(dep.kind, 'scoped', 'deployments/{id}/statuses must not satisfy the statuses scope');
        assert.strictEqual(dep.kind, 'unknown', 'an unregistered deployment-status call must fail loudly');
        assert.strictEqual(fixture('website/app/api/admin/triage/pipeline/route.ts',
          "await githubFetch(`/repos/${o}/${r}/deployments/${id}/statuses`, t);")[0].kind, 'non-installation');
        const commit = fixture('a.js', "await githubFetch(`/repos/${o}/${r}/commits/${sha}/statuses`, t);")[0];
        assert.strictEqual(commit.kind, 'scoped');
        assert.strictEqual(commit.required.key, 'statuses');
      });

      it('control: the customer-repo actions reads are covered by `actions: read`; the operator-token dispatch is not an App call (D-AR)', () => {
        const read = fixture('lib/ai-ci-fixer-core.js', "await githubRequest(t, 'GET', `/repos/${r}/actions/runs/${id}`, null, o);")[0];
        assert.strictEqual(read.kind, 'scoped');
        assert.deepStrictEqual(read.required, { key: 'actions', level: 'read' });
        const src = 'await fetch(`${GH_API}/repos/${GATETEST_REPO}/actions/workflows/${F}/dispatches`, {\n  method: "POST",\n});';
        // registered: quiet in the route that carries the operator token...
        const dispatch = fixture('website/app/api/scan/ci-fix/route.ts', src)[0];
        assert.strictEqual(dispatch.kind, 'non-installation');
        assert.strictEqual(scopeForRequest('POST', dispatch.call.apiPath), null, 'the dispatch must NOT need actions:write of the App');
        // ...and loud anywhere else
        assert.strictEqual(fixture('website/app/lib/other-dispatcher.ts', src)[0].kind, 'unknown');
        // an unrelated new call in the fixer file is still loud
        assert.strictEqual(
          fixture('lib/ai-ci-fixer-core.js', "await githubRequest(t, 'POST', `/repos/${r}/hooks`, null, o);")[0].kind, 'unknown');
      });

      it('control pair: PATH_SCOPES maps the repo\'s own /actions/<resource> and nothing that merely contains "actions"', () => {
        const key = (m, p) => (scopeForRequest(m, p) || {}).key || null;
        // fires
        assert.deepStrictEqual(scopeForRequest('GET', '/repos/o/r/actions/runs/1'), { key: 'actions', level: 'read' });
        assert.deepStrictEqual(scopeForRequest('GET', '/repos/o/r/actions/runs/1/jobs'), { key: 'actions', level: 'read' });
        assert.deepStrictEqual(scopeForRequest('GET', '/repos/o/r/actions/jobs/9/logs'), { key: 'actions', level: 'read' });
        // quiet: look alike paths keep their own scope, or none
        assert.strictEqual(key('GET', '/repos/o/r/contents/.github/actions/a.yml'), 'contents');
        assert.notStrictEqual(key('GET', '/repos/o/r/git/refs/heads/actions/x'), 'actions');
        assert.strictEqual(key('POST', '/repos/o/r/git/refs/heads/actions/x'), 'contents');
        // not silently absorbed: secrets, permissions and a dispatch fall through as undeclared
        assert.strictEqual(scopeForRequest('GET', '/repos/o/r/actions/secrets'), null);
        assert.strictEqual(scopeForRequest('PUT', '/repos/o/r/actions/permissions'), null);
        assert.strictEqual(scopeForRequest('POST', '/repos/o/r/actions/workflows/ci.yml/dispatches'), null);
      });

      it('control: a write call on an actions path is flagged against the read-only declaration', () => {
        const [hit] = fixture('src/new.js', "await githubApi('POST', `/repos/${o}/${r}/actions/runs/${id}/rerun`, token);");
        assert.strictEqual(hit.kind, 'undeclared-scope');
        assert.match(hit.detail, /actions:write, but APP_PERMISSIONS declares actions:read/);
      });

      it('control: the issue-creation fallback is covered by the declared issues scope', () => {
        const [hit] = fixture('lib/ai-ci-fixer-core.js', "return githubRequest(token, 'POST', `/repos/${repo}/issues`, { title, body }, opts);");
        assert.strictEqual(hit.kind, 'scoped');
        assert.deepStrictEqual(hit.required, { key: 'issues', level: 'write' });
      });

      it('positive control: a user-token call through an INJECTED function is flagged even where an installation scope matches its path', () => {
        const [hit] = fixture('website/app/lib/new-proof.js', "const r = await deps.githubApi('GET', `/repos/${o}/${r}`, userToken);");
        assert.strictEqual(hit.call.tokenArg, 'userToken');
        assert.strictEqual(hit.kind, 'unknown');
        assert.match(hit.detail, /user token/);
      });

      it('positive control: a wrapped callee with another name is still seen', () => {
        const [hit] = fixture('website/app/lib/new-proof.js', "await callGithub('GET', `/user/orgs`, userToken);");
        assert.strictEqual(hit.kind, 'unknown');
      });

      it('control: the registered user-token call is accepted, and an installation-token call keeps its scope rule', () => {
        const [reg] = fixture('website/app/lib/repo-ownership.js', "await githubApi('GET', `/repos/${owner}/${name}`, userToken);");
        assert.strictEqual(reg.kind, 'non-installation');
        const [inst] = fixture('src/new.js', "await githubApi('GET', `/repos/${o}/${r}`, installationToken);");
        assert.strictEqual(inst.kind, 'scoped');
      });

      it('control: a comment is not a call', () => {
        assert.deepStrictEqual(extractCalls('x.js', "// githubApi('POST', `/repos/o/r/hooks`)\n * request('GET', '/user')\n"), []);
      });
    });
  });

  describe('the Marketplace listing matches the declaration', () => {
    const listing = read(LISTING);

    it('states every permission at the declared level', () => {
      const missing = permissionTableRows().filter((row) => !listing.includes(row));
      assert.deepStrictEqual(
        missing, [],
        `${LISTING} permission table has drifted from src/core/github-app-permissions.js. `
        + 'Copy the rows exactly — a reviewer compares this table against the live App.',
      );
    });

    it('subscribes to every webhook event the handler branches on', () => {
      const handler = read('website/app/lib/github-events.js');
      for (const event of WEBHOOK_EVENTS) {
        assert.ok(
          new RegExp(`eventType === ['"]${event}['"]`).test(handler),
          `github-events.js does not handle '${event}', but it is declared as required. `
          + 'Either the handler lost a branch or the declaration is stale.',
        );
        assert.ok(
          listing.includes(`\`${event}\``),
          `${LISTING} does not list the '${event}' webhook event. An event handled in code but not `
          + 'subscribed on the live App fails silently — nothing errors, the feature just never fires.',
        );
      }
    });

    it('points at the live domain, never the dead one', () => {
      // gatetest.ai entered registry redemption 2026-07-29 and returns
      // NXDOMAIN. A reviewer clicking through from the listing to a dead site
      // is a certain rejection. Email addresses are deliberately exempt — the
      // Bible keeps @gatetest.ai until Resend verifies the .io domain.
      const origin = siteUrl();
      const dead = [];
      listing.split('\n').forEach((line, i) => {
        const withoutEmail = line.replace(/[\w.+-]+@gatetest\.ai/g, '');
        if (/https?:\/\/(?:www\.)?gatetest\.ai/.test(withoutEmail)) {
          dead.push(`${LISTING}:${i + 1} — ${line.trim().slice(0, 100)}`);
        }
      });
      assert.deepStrictEqual(
        dead, [],
        `The listing links to gatetest.ai, which returns NXDOMAIN. Use ${origin}.`,
      );
    });

    it('keeps the pricing section free-only', () => {
      // The 2026-05-14 rejection was for describing paid functionality on an
      // app with ~0 installs and no real Marketplace plan. Craig: "I may not
      // get the third opportunity."
      const pricing = listing.split('## Pricing model')[1] || '';
      const section = pricing.split('\n## ')[0];
      assert.ok(
        !/\b(per month|\$\d+\s*\/\s*mo|paid plan)\b/i.test(section),
        'The listing appears to attach a paid Marketplace plan. That is the exact reason the '
        + '2026-05-14 submission was rejected — Free plan only until >=100 installs + verified publisher.',
      );
    });
  });

  describe('the install page and preflight read the declaration', () => {
    it('the install page renders permissions from the source of truth', () => {
      const page = read(SETUP_PAGE);
      assert.ok(
        /from ["']@\/app\/lib\/github-app-permissions["']/.test(page),
        `${SETUP_PAGE} must import APP_PERMISSIONS rather than restate the list. `
        + 'A hand-written copy here is what put "Contents: Read" in front of customers while '
        + 'GitHub was asking them for write access.',
      );
      // The page is what the user reads before clicking Install, so it must
      // name every scope GitHub will request.
      for (const p of APP_PERMISSIONS) {
        assert.ok(
          !new RegExp(`perm:\\s*["']${p.display}["']`).test(page),
          `${SETUP_PAGE} hardcodes a row for "${p.display}". Delete it — the list is generated.`,
        );
      }
    });

    it('preflight asserts against the source of truth', () => {
      const preflight = read(PREFLIGHT);
      assert.ok(
        /require\(['"]\.\.\/src\/core\/github-app-permissions\.js['"]\)/.test(preflight),
        `${PREFLIGHT} must import the declaration, not re-type the permission list.`,
      );
      assert.ok(
        !/const REQUIRED_APP_PERMS = \[['"]/.test(preflight),
        `${PREFLIGHT} still hardcodes REQUIRED_APP_PERMS — derive it from writeScopes().`,
      );
    });

    it('preflight blocks on placeholder env values, not just missing ones', () => {
      // 2026-08-12: production's GATETEST_PRIVATE_KEY held the pasted setup-doc
      // example, so GitHub App JWT auth was dead — no commit statuses, no PR
      // comments. /api/status detects this and returns `invalid_placeholders`,
      // but the preflight read only the two "missing" lists, so it printed DO
      // NOT SUBMIT for four lesser reasons and never named the fatal one.
      // "Set" is not "valid"; a var set to filler defeats every absence check.
      const preflight = read(PREFLIGHT);
      assert.ok(
        /invalid_placeholders/.test(preflight),
        `${PREFLIGHT} must consume /api/status's invalid_placeholders — a var set to filler passes every "is it missing?" check while the feature it powers is dead.`,
      );
    });

    it('preflight audits the App whose private key is on the production box', () => {
      // INVERTED from 2026-08-05 to 2026-09-10: this test and the preflight
      // named `gatetesthq` (3322634, `Gate-Test` org) as live and told the
      // operator to delete `gatetest-hq` (3766251, `crclabs-hq` org). The box
      // says GATETEST_APP_ID=3766251, and a real webhook completed end to end
      // through it on 2026-09-10. Following the old text would have deleted
      // production. The identity is imported, and the stale one is pinned by
      // id so the duplicate warning can never again point at the live App.
      assert.strictEqual(APP_SLUG, 'gatetest-hq');
      assert.strictEqual(APP_ID, 3766251);
      const preflight = read(PREFLIGHT);
      assert.ok(
        /\bAPP_SLUG,\s*APP_ID\b[\s\S]*?require\(['"]\.\.\/src\/core\/github-app-permissions\.js['"]\)/.test(preflight),
        `${PREFLIGHT} must import APP_SLUG + APP_ID from the declaration, never re-type the identity.`,
      );
      assert.ok(
        /'crclabs-hq'/.test(preflight),
        `${PREFLIGHT} must probe crclabs-hq, which owns the live gatetest-hq app (3766251).`,
      );
      assert.ok(
        /STALE_APP_SLUG = 'gatetesthq'/.test(preflight) && /STALE_APP_ID = 3322634/.test(preflight),
        `${PREFLIGHT} must pin gatetesthq (3322634) as the STALE duplicate, by slug and id.`,
      );
      assert.ok(
        !/\bAPP_SLUG = 'gatetesthq'/.test(preflight) && !/\bAPP_ID = 3322634/.test(preflight),
        `${PREFLIGHT} names gatetesthq (3322634) as canonical — that is the stale duplicate, not the App whose key is on the box.`,
      );
    });

    it('preflight audits the App config the 2026-09-10 audit found wrong', () => {
      // The live App had push + pull_request only, a description selling
      // "102 modules" / "Nuclear" / "Pay per scan", checks:write nobody
      // uses, and the preflight said OK — because it never read any of it.
      const preflight = read(PREFLIGHT);
      assert.ok(
        /\bWEBHOOK_EVENTS\b/.test(preflight) && /meta\.events/.test(preflight),
        `${PREFLIGHT} must compare the App's subscribed events against WEBHOOK_EVENTS.`,
      );
      assert.ok(
        /pay per scan\|subscription\|\\\$\\d\|nuclear/i.test(preflight),
        `${PREFLIGHT} must reject paid-plan language in the App description.`,
      );
      assert.ok(
        /BUILT_IN_MODULES/.test(preflight) && /LIVE_MODULE_COUNT/.test(preflight),
        `${PREFLIGHT} must derive the module count from the registry, never a typed number.`,
      );
      // The over-grant warning now lives in appPermissionRecords (GT-F.92),
      // exercised with its control pair by tests/marketplace-preflight-permissions.test.js.
      assert.ok(
        /appPermissionRecords/.test(preflight) && /no shipped code needs/.test(preflight),
        `${PREFLIGHT} must warn on a granted scope that no shipped code declares (over-grant).`,
      );
      assert.ok(
        /external_url/.test(preflight) && /siteUrl\(\)/.test(preflight) && !/'https:\/\/gatetest\.io'/.test(preflight),
        `${PREFLIGHT} must check external_url against siteUrl(), not a domain literal.`,
      );
    });
  });
});
