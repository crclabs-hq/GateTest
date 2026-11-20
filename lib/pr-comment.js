'use strict';

// The severity map: the one band per finding (and its glyph) every surface
// prints. Relative require: this file is shipped in the npm package beside
// src/, runs from the Action's full checkout, and the website requires it by
// relative path too.
const { SEVERITY_BANDS, bandOf } = require('../src/core/severity-map');

/**
 * The ONE GateTest pull-request comment: its marker, how it is found and
 * updated in place, and the shared pieces every renderer prints the same way.
 *
 * Why (move 7 audit, 2026-10-15, re-verified on gcom/main 24570bcf):
 *   - the Action (scripts/post-scan-summary-comment.js) marked its comment
 *     `<!-- gatetest-scan-summary -->` while the App (website/app/lib/
 *     github-callback.js) and the HostBridge marked theirs
 *     `<!-- gatetest-bot:gate-summary:v1 -->` — a repo with both installed
 *     got TWO GateTest verdicts on every PR;
 *   - the Action read one page of 100 comments, so on a PR past 100 comments
 *     it never found its own and posted a new one on every run;
 *   - src/app-server.js and the Gluecron path never looked at all, and
 *     /api/scan/fix posted up to four separate comments that nothing updated.
 *
 * Every poster now calls `upsertPrComment` with a host "port" (three calls:
 * list a page, update one comment, create one). The body is found by marker,
 * updated in place, and any OTHER copy this gate wrote is collapsed to a
 * one-line "superseded" note — one comment per gate per PR, always current.
 *
 * Whose comment it is (move-7 review, 2026-10-16) — a comment is written
 * only when BOTH hold:
 *   - GateTest's own identity wrote it: a bot/App account, or the login the
 *     token itself posts as (a PAT). A human comment that merely quotes the
 *     marker was being overwritten (Forbidden #14), and a PR author could
 *     plant the marker and later edit the "verdict" into a pass;
 *   - THIS gate wrote it (`source`: the App-side posters are `app`, the
 *     Action is `action`). With one shared comment the last writer won: the
 *     Action's diff-scoped pass replaced the App's whole-repo BLOCKED
 *     verdict while the App's check stayed red. Each gate owns its own
 *     comment; a repo running both gets two, and neither can hide the other.
 * Every comment skipped for either reason is counted in the result.
 *
 * Plain CommonJS whose only dependency is the engine's severity map (src/
 * core/severity-map.js, itself dependency-free): the engine (src/), the
 * Action (scripts/, from the action's own checkout) and the website
 * (website/app/lib/*.js by relative require, routes by `@lib/pr-comment`)
 * all import it. The npm package ships lib/ and src/ (package.json "files").
 */

/** The gate verdict comment — Action, App, app-server, HostBridge, Gluecron. */
const PR_COMMENT_MARKER = '<!-- gatetest-bot:gate-summary:v1 -->';

/**
 * Markers older posters wrote for the SAME comment. Matched (never written)
 * so the first run after this change adopts the old comment instead of
 * adding a second one. The Action wrote this until 2026-10-15.
 */
const LEGACY_PR_COMMENT_MARKERS = Object.freeze(['<!-- gatetest-scan-summary -->']);

/**
 * The fix report on a PR GateTest opened (/api/scan/fix): verification,
 * architecture notes, pair review and confidence in ONE comment. A separate
 * kind on purpose — when the gate later scans that fix PR, its verdict must
 * not overwrite the pair review the customer paid for.
 */
const FIX_REPORT_MARKER = '<!-- gatetest-bot:fix-report:v1 -->';

/**
 * Which GateTest gate wrote a comment. `app` is every server-side poster
 * (the hosted App, src/app-server.js, the HostBridge, the Gluecron path);
 * `action` is scripts/post-scan-summary-comment.js.
 */
const COMMENT_SOURCES = Object.freeze(['app', 'action']);
const DEFAULT_SOURCE = 'app';

/** The hidden line that names the gate that wrote a comment. */
function sourceMarker(source) {
  return `<!-- gatetest-bot:source:${source} -->`;
}

/**
 * The gate that wrote `body`. A comment from before 2026-10-16 carries no
 * source line: the old Action marker means the Action wrote it; the shared
 * marker without a source line was only ever written by the App-side
 * posters (the Action wrote its own marker until this change).
 */
function sourceOf(body) {
  const m = /<!-- gatetest-bot:source:([a-z]+) -->/.exec(body);
  if (m) return m[1];
  if (LEGACY_PR_COMMENT_MARKERS.some((l) => body.includes(l))) return 'action';
  return DEFAULT_SOURCE;
}

/** `{login, bot}` off a GitHub-shaped comment (GitHub and Gluecron /api/v3). */
function commentAuthor(c) {
  const u = c && c.user && typeof c.user === 'object' ? c.user : null;
  return { login: u && typeof u.login === 'string' ? u.login : null, bot: Boolean(u) && u.type === 'Bot' };
}

/** Written into a duplicate we collapsed; deliberately matches no kind above. */
const SUPERSEDED_MARKER = '<!-- gatetest-bot:superseded -->';

const SUPERSEDED_BODY = `${SUPERSEDED_MARKER}\n_Superseded — the current GateTest result is in the other GateTest comment on this pull request._`;

/** GitHub's maximum page size; Gluecron's /api/v3 honours the same. */
const COMMENTS_PER_PAGE = 100;
/** 10 × 100 = 1,000 comments read before the search is called partial. */
const MAX_COMMENT_PAGES = 10;
/** Bound on duplicate collapses per run — one bad PR never becomes N writes. */
const MAX_SUPERSEDE = 5;

/**
 * Severity by SHAPE and WORD, never hue (design law). Both come from the
 * severity map (src/core/severity-map.js): the band is `bandOf`'s answer —
 * the same call the CLI's JSON and the hosted free suite make — and each
 * band's glyph and word are its entry, so a held error reads "◆ error, not
 * blocking" here exactly as it does on /playground and in `--format json`
 * (onboarding PR 12, tests/one-severity-map.test.js). Until 2026-10-23 this
 * table kept its own capitalised words ("Error" for an error the gate does
 * not enforce), a second vocabulary for the one band. The glyphs are the
 * owner console's mark table, website/app/admin/_ui/marks.ts —
 * tests/pr-comment.test.js pins that the two agree. Pictographic emoji
 * paint in the font's own colours (website/app/lib/admin-hue.js), so a
 * comment carries none.
 */
const FINDING_MARKS = Object.freeze(Object.fromEntries(
  Object.entries(SEVERITY_BANDS).map(([band, b]) => [band, Object.freeze({ glyph: b.glyph, label: b.word })])
));

/** Headline state marks: passed, failed, cannot tell, and findings-not-enforced. */
const STATE_MARKS = Object.freeze({
  passed: '●',
  failed: '■',
  cannotTell: '◌',
  advisory: '◐',
});

/**
 * The mark for one finding: the severity map decides the band (an `error`
 * is blocking only when the engine said `blocking: true`; otherwise it is
 * shown, not enforced) and gives its glyph and word.
 * @param {{blocking?: boolean, severity?: string}} f
 */
function findingMark(f) {
  return FINDING_MARKS[bandOf(f)] || FINDING_MARKS.info;
}

/**
 * The Fifty, move 14: a model's judgment is labelled wherever a finding is
 * listed, so a reviewer never weighs it like a deterministic rule. Reads
 * `verdictSource` off the finding (set once, in runner.js addCheck).
 */
function modelJudgedTag(f) {
  return f && f.verdictSource === 'model' ? ' _(model-judged)_' : '';
}

/**
 * Root cause on a red run (move 12): why it blocked, which commit git blame
 * resolves it to (or the engine's honest "not checked"/"unknown"), and the
 * replay command. Empty on a green run — never fabricated.
 * @param {{why?: string, since?: {sha?: string|null, subject?: string|null}, replay?: string}|null} rootCause
 * @returns {string[]}
 */
function renderRootCauseLines(rootCause) {
  if (!rootCause || !rootCause.why) return [];
  const since = rootCause.since || {};
  const sinceText = since.sha
    ? `${String(since.sha).slice(0, 8)} ${since.subject || ''}`.trim()
    : since.subject || 'unknown';
  const lines = ['<details><summary>Root cause</summary>', ''];
  lines.push(`- **why:** ${rootCause.why}`);
  lines.push(`- **since:** ${sinceText}`);
  if (rootCause.replay) lines.push(`- **replay:** \`${String(rootCause.replay).replace(/`/g, "'")}\``);
  lines.push('', '</details>', '');
  return lines;
}

/**
 * Rule standing (ADR-021 Stage 1): never silent about a finding whose rule has
 * not earned blocking. `standing` is `summary.standing` from the engine report.
 * Empty when standing is not enforced or changed nothing.
 * @param {{enforced?:boolean, graceUntil?:string, blockingUnderGrace?:number, notBlockingWarning?:number, notChecked?:number}|null} standing
 * @returns {string[]}
 */
function renderStandingLines(standing) {
  if (!standing || standing.enforced !== true) return [];
  const g = standing.blockingUnderGrace || 0;
  const w = standing.notBlockingWarning || 0;
  const n = standing.notChecked || 0;
  if (g + w + n === 0) return [];
  const lines = ['<details><summary>Rule standing</summary>', ''];
  if (g > 0) lines.push(`- ${g} finding${g === 1 ? '' : 's'} from unproven rules: unproven — blocking under grace until ${standing.graceUntil}`);
  if (w > 0) lines.push(`- ${w} finding${w === 1 ? '' : 's'} from unproven rules reported as warnings, not blocking`);
  if (n > 0) lines.push(`- ${n} finding${n === 1 ? '' : 's'} from rules below the precision bar: not checked, not blocking`);
  lines.push('', '</details>', '');
  return lines;
}

/** Markers that identify a comment of this kind (current first, then legacy). */
function markersFor(marker) {
  return marker === PR_COMMENT_MARKER ? [PR_COMMENT_MARKER, ...LEGACY_PR_COMMENT_MARKERS] : [marker];
}

function carriesAny(body, markers) {
  return typeof body === 'string' && markers.some((m) => body.includes(m));
}

/**
 * The carriers this gate may write: written by GateTest's identity (a bot,
 * or the token's own login — `port.whoAmI`, asked at most once and only
 * when a carrier is not a bot's) and by this `source`. Counts the rest on
 * `out`. An identity that cannot be read trusts no non-bot comment.
 */
async function ownComments(port, carriers, source, out) {
  let self;
  const selfLogin = async () => {
    if (self !== undefined) return self;
    try { self = typeof port.whoAmI === 'function' ? await port.whoAmI() : null; } catch { self = null; } // error-ok — an unreadable identity adopts no non-bot comment; each skip is counted in `ignored`
    return self;
  };
  const own = [];
  for (const c of carriers) {
    const author = commentAuthor(c);
    const ours = author.bot || (author.login !== null && author.login === await selfLogin());
    if (!ours) { out.ignored += 1; continue; }
    if (sourceOf(c.body) !== source) { out.otherSource += 1; continue; }
    own.push({ id: c.id, body: c.body });
  }
  return own;
}

/**
 * Find-and-update-in-place, else create. Never throws.
 *
 * The port is three host calls, each resolving (never rejecting is not
 * required — a throw is caught and reported), plus one optional:
 *   listPage(page, perPage) → Array<{id, body, user?}>   (throw on a non-200)
 *   update(id, body)        → {ok, status}
 *   create(body)            → {ok, status, id?}
 *   whoAmI()                → login the token posts as, or null — asked only
 *                             when a marker-carrying comment is not a bot's
 *
 * Outcomes, all reported, none silent:
 *   updated / unchanged — the existing comment now says this (unchanged: it
 *     already did, so no write);
 *   created — none found, OR every match refused the update (a 403 on a
 *     comment another identity wrote, or a host with no edit endpoint), OR
 *     the lookup failed. `lookup` says which: a fresh verdict in a second
 *     comment beats a stale verdict in the first one;
 *   failed — the final write itself failed;
 *   skipped — `createIfMissing: false` and no comment of ours exists (or none
 *     could be edited): nothing was written. `ok` is true only when that is
 *     the whole truth — a failed or partial lookup (more pages than were read),
 *     or a comment we could not edit, is `ok: false`, because a stale comment
 *     may still be standing. The free
 *     public-repo comment uses this to stay silent on a clean PR while still
 *     correcting an earlier comment (lib/public-pr-comment.js).
 *
 * @param {{port: object, body: string, marker?: string, perPage?: number, maxPages?: number, createIfMissing?: boolean}} opts
 * @returns {Promise<{ok: boolean, action: 'updated'|'unchanged'|'created'|'failed'|'skipped', status?: number,
 *   commentId?: string|number|null, lookup: 'complete'|'partial'|'failed', pagesRead: number,
 *   matches: number, refused: number, superseded: number, ignored: number, otherSource: number,
 *   reason?: string}>}
 *
 * `source` names the gate writing (COMMENT_SOURCES); `ignored` counts
 * marker-carrying comments another author wrote, `otherSource` the other
 * gate's comments — neither is ever written to.
 */
async function upsertPrComment({ port, body, marker = PR_COMMENT_MARKER, source = DEFAULT_SOURCE, perPage = COMMENTS_PER_PAGE, maxPages = MAX_COMMENT_PAGES, createIfMissing = true }) {
  if (!COMMENT_SOURCES.includes(source)) throw new Error(`upsertPrComment: unknown source "${source}"`);
  const withMarker = typeof body === 'string' && body.includes(marker) ? body : `${body || ''}\n\n${marker}`;
  const text = withMarker.includes(sourceMarker(source)) ? withMarker : `${withMarker}\n${sourceMarker(source)}`;
  const markers = markersFor(marker);
  const out = { ok: false, action: 'failed', lookup: 'complete', pagesRead: 0, matches: 0, refused: 0, superseded: 0, ignored: 0, otherSource: 0 };

  /** @type {Array<{id: string|number, body: string, user?: object}>} */
  const carriers = [];
  try {
    let page = 1;
    for (; page <= maxPages; page += 1) {
      const batch = await port.listPage(page, perPage);
      out.pagesRead = page;
      const list = Array.isArray(batch) ? batch : [];
      for (const c of list) {
        if (c && c.id !== undefined && c.id !== null && carriesAny(c.body, markers)) carriers.push(c);
      }
      if (list.length < perPage) break;
    }
    if (page > maxPages) out.lookup = 'partial';
  } catch (err) {
    out.lookup = 'failed';
    out.reason = `lookup failed: ${err && err.message ? err.message : String(err)}`;
  }
  const found = await ownComments(port, carriers, source, out);
  out.matches = found.length;

  let keeper = null;
  for (const c of found) {
    if (c.body === text) { keeper = c; out.action = 'unchanged'; out.ok = true; out.status = 200; break; }
    let res;
    try { res = await port.update(c.id, text); } catch (err) { res = { ok: false, reason: err && err.message }; }
    if (res && res.ok) { keeper = c; out.action = 'updated'; out.ok = true; out.status = res.status; break; }
    out.refused += 1;
    out.status = res && res.status;
  }

  if (keeper) {
    out.commentId = keeper.id;
    for (const c of found) {
      if (c === keeper || out.superseded >= MAX_SUPERSEDE) continue;
      try {
        const res = await port.update(c.id, SUPERSEDED_BODY);
        if (res && res.ok) out.superseded += 1;
      } catch { /* error-ok — a duplicate we may not edit stays; counted by matches − superseded − 1 */ }
    }
    return out;
  }

  if (!createIfMissing) {
    out.action = 'skipped';
    out.ok = out.lookup === 'complete' && out.refused === 0;
    if (!out.ok && !out.reason) {
      out.reason = out.lookup === 'partial'
        ? `lookup stopped after ${out.pagesRead} pages: an earlier comment may be standing on a page not read`
        : 'could not confirm that no earlier comment is standing';
    }
    return out;
  }

  let created;
  try { created = await port.create(text); } catch (err) { created = { ok: false, reason: err && err.message }; }
  out.status = created && created.status;
  if (created && created.ok) {
    out.ok = true;
    out.action = 'created';
    out.commentId = created.id === undefined ? null : created.id;
  } else {
    out.ok = false;
    out.action = 'failed';
    out.reason = [out.reason, `create failed${created && created.status ? ` (HTTP ${created.status})` : ''}${created && created.reason ? `: ${created.reason}` : ''}`]
      .filter(Boolean).join('; ');
  }
  return out;
}

/**
 * GitHub issue-comment port (a PR's conversation tab is its issue thread).
 * `request(method, path, body)` resolves `{status, data}` against
 * https://api.github.com — each caller brings its own transport (fetch,
 * https.request, a test double), so this file stays dependency-free.
 */
function githubCommentPort({ request, owner, repo, prNumber }) {
  const base = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return {
    async listPage(page, perPage) {
      const r = await request('GET', `${base}/issues/${prNumber}/comments?per_page=${perPage}&page=${page}`);
      if (!r || r.status !== 200) throw new Error(`list comments HTTP ${r && r.status}`);
      return Array.isArray(r.data) ? r.data : [];
    },
    async update(id, body) {
      const r = await request('PATCH', `${base}/issues/comments/${encodeURIComponent(String(id))}`, { body });
      return { ok: Boolean(r) && r.status === 200, status: r && r.status };
    },
    async create(body) {
      const r = await request('POST', `${base}/issues/${prNumber}/comments`, { body });
      return { ok: Boolean(r) && r.status === 201, status: r && r.status, id: r && r.data && r.data.id };
    },
    // A user token (PAT) posts as that user; an App or Actions token posts
    // as a bot (and gets 403 here — the bot check never needs this call).
    async whoAmI() {
      const r = await request('GET', '/user');
      return r && r.status === 200 && r.data && typeof r.data.login === 'string' ? r.data.login : null;
    },
  };
}

/**
 * Gluecron port. Reads through the GitHub-compatible /api/v3 list (a PR's
 * general comments when no issue holds that number), creates through the
 * PR-specific /api/v2 route (unambiguous: Gluecron numbers PRs and issues
 * separately), and updates through /api/v3's GitHub-shaped PATCH.
 *
 * Measured 2026-10-15 on Gluecron main: the PATCH route does not exist yet
 * (comment edit is web-form only, `issue-thread.tsx`), so `update` answers
 * 404 and the upsert reports `refused` and creates — a fresh verdict, never
 * a stale one. When Gluecron ships the route this port updates in place with
 * no GateTest change. The gap is filed in the move-7 PR body.
 */
function gluecronCommentPort({ request, owner, repo, prNumber }) {
  const o = encodeURIComponent(owner);
  const r = encodeURIComponent(repo);
  return {
    async listPage(page, perPage) {
      const res = await request('GET', `/api/v3/repos/${o}/${r}/issues/${prNumber}/comments?per_page=${perPage}&page=${page}`);
      if (!res || res.status !== 200) throw new Error(`list comments HTTP ${res && res.status}`);
      return Array.isArray(res.data) ? res.data : [];
    },
    async update(id, body) {
      const res = await request('PATCH', `/api/v3/repos/${o}/${r}/issues/comments/${encodeURIComponent(String(id))}`, { body });
      return { ok: Boolean(res) && res.status === 200, status: res && res.status };
    },
    async create(body) {
      const res = await request('POST', `/api/v2/repos/${o}/${r}/pulls/${prNumber}/comments`, { body });
      const ok = Boolean(res) && (res.status === 201 || res.status === 200);
      return { ok, status: res && res.status, id: res && res.data && res.data.id };
    },
    // Gluecron reports every author as type "User" (github-compat-shapes.ts
    // ghUserSummary), so GateTest's own comments are known by login alone.
    async whoAmI() {
      const res = await request('GET', '/api/v3/user');
      return res && res.status === 200 && res.data && typeof res.data.login === 'string' ? res.data.login : null;
    },
  };
}

/** One log line for any upsert outcome — the same words on every host. */
function describeUpsert(result) {
  const bits = [`${result.action}${result.commentId !== undefined && result.commentId !== null ? ` #${result.commentId}` : ''}`];
  if (result.lookup !== 'complete') bits.push(`lookup ${result.lookup}`);
  if (result.refused) bits.push(`${result.refused} match${result.refused === 1 ? '' : 'es'} refused the update`);
  if (result.superseded) bits.push(`${result.superseded} duplicate${result.superseded === 1 ? '' : 's'} collapsed`);
  if (result.ignored) bits.push(`${result.ignored} comment${result.ignored === 1 ? '' : 's'} by another author ignored`);
  if (result.otherSource) bits.push(`${result.otherSource} comment${result.otherSource === 1 ? '' : 's'} from the other GateTest gate left as is`);
  if (result.reason) bits.push(result.reason);
  return bits.join(' · ');
}

module.exports = {
  PR_COMMENT_MARKER,
  LEGACY_PR_COMMENT_MARKERS,
  FIX_REPORT_MARKER,
  SUPERSEDED_MARKER,
  COMMENT_SOURCES,
  sourceMarker,
  sourceOf,
  commentAuthor,
  COMMENTS_PER_PAGE,
  MAX_COMMENT_PAGES,
  MAX_SUPERSEDE,
  FINDING_MARKS,
  STATE_MARKS,
  findingMark,
  modelJudgedTag,
  renderRootCauseLines,
  renderStandingLines,
  upsertPrComment,
  githubCommentPort,
  gluecronCommentPort,
  describeUpsert,
};
