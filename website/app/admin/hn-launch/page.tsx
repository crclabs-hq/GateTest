"use client";

/**
 * HN-launch dashboard — phone-friendly review surface.
 *
 * Workflow:
 *   1. Operator pastes their Show HN URL (or item id) into the box
 *   2. Page polls /api/admin/hn-launch/poll every 60s
 *   3. Each new comment lands in the queue with a drafted reply
 *      (banner-prefixed "[DRAFT — REVIEW BEFORE POSTING]")
 *   4. Operator hits "Copy draft", then "Open HN reply form": HN's own
 *      form opens in a new tab, operator pastes + clicks Reply on HN
 *   5. Operator hits "Mark replied": the comment id moves to the seen
 *      set (localStorage) and won't reappear
 *
 * State and handlers: ./useHnLaunch.ts. Persistence is client-side only
 * (localStorage); comment ids already handled never re-trigger a draft.
 *
 * Boss-Rule respect: this surface NEVER posts to HN. It assists the
 * human who posts.
 */

import { Mark, RelativeTime } from "../_ui";
import "../integrations/screens.css";
import "./hn-launch.css";
import { DraftCard } from "./DraftCard";
import { useHnLaunch } from "./useHnLaunch";

export default function HnLaunchDashboard() {
  const hn = useHnLaunch();
  const { storyId, storyMeta, stats, error, polling, lastPolledAt, visibleDrafts } = hn;
  // Empty is a claim about a read that worked: only after a poll that returned, and no failure since.
  const readOk = lastPolledAt !== null && error === null;

  return (
    <div className="gt-scr gt-stack">
      <header className="gt-page-h">
        <div>
          <h1>HN launch</h1>
          <p>Drafts replies for review. Nothing here posts to HN.</p>
        </div>
        <a href="/admin" className="gt-link">Back to overview</a>
      </header>

      <section className="gt-panel" aria-labelledby="hn-watch-h">
        <div className="gt-panel-h">
          <h2 id="hn-watch-h">Watch a story</h2>
          <span className="gt-read-stamp">auto-polls every 60s</span>
        </div>
        <div className="gt-panel-b">
          <form onSubmit={hn.handleStorySubmit} className="hn-form">
            <label htmlFor="hn-story-id">HN item id or URL</label>
            <div className="hn-form-row">
              <input
                key={storyId}
                id="hn-story-id"
                name="storyId"
                type="text"
                defaultValue={storyId}
                placeholder="HN item id or full URL (e.g. 43210000 or https://news.ycombinator.com/item?id=43210000)"
              />
              <button type="submit" className="gt-admin-btn gt-admin-btn-primary">
                Watch this thread
              </button>
            </div>
          </form>
          <div className="hn-bar">
            <button type="button" onClick={hn.poll} disabled={!storyId || polling} className="gt-admin-btn">
              {polling ? "Polling…" : "Poll now"}
            </button>
            <label className="hn-check">
              <input type="checkbox" checked={hn.autoPoll} onChange={(e) => hn.setAutoPoll(e.target.checked)} />
              Auto-poll every 60s
            </label>
            <button type="button" onClick={hn.clearSeen} className="gt-admin-btn">
              Reset seen ({hn.seen.size})
            </button>
            {lastPolledAt && <span className="hn-stamp">Last poll <RelativeTime value={lastPolledAt} /></span>}
          </div>
        </div>
      </section>

      <section className="gt-panel" aria-labelledby="hn-watching-h">
        <div className="gt-panel-h">
          <h2 id="hn-watching-h">Watching</h2>
          <span className="gt-read-stamp">{storyId ? (storyMeta ? "read" : polling ? "polling" : "not read") : "nothing watched"}</span>
        </div>
        <div className="gt-panel-b">
          {storyMeta ? (
            <div>
              <div className="hn-title">{storyMeta.title || `Item #${storyMeta.id}`}</div>
              <div className="hn-meta">
                by {storyMeta.author || "?"} &middot; {storyMeta.points ?? 0} pts &middot;{" "}
                {stats?.totalCommentsInThread ?? 0} comments &middot; {stats?.voiceExamplesUsed ?? 0} voice examples loaded
              </div>
            </div>
          ) : (
            <p className="hn-none">
              <Mark kind="notrun" />
              {storyId
                ? polling ? "Polling the thread…" : "Not read: this thread has not been polled yet."
                : "Paste the HN item id or URL above to start watching."}
            </p>
          )}
        </div>
      </section>

      {error && (
        <div role="alert" className="gt-note" data-state="failed">
          <Mark kind="failed" />
          <span><b>Failed</b> — {error}</span>
        </div>
      )}

      {stats && stats.overPerPollCap > 0 && (
        <div role="status" className="gt-note" data-state="cannot-tell">
          <Mark kind="notrun" />
          <span>{stats.overPerPollCap} more comment(s) pending — hit Poll now to draft them.</span>
        </div>
      )}

      {visibleDrafts.length === 0 && storyId && readOk && !polling && (
        <div className="gt-note">
          <Mark kind="pass" />
          <span>No new comments to reply to. The dashboard auto-polls every 60s.</span>
        </div>
      )}

      <div className="hn-list">
        {visibleDrafts.map((d) => (
          <DraftCard
            key={d.commentId}
            draft={d}
            copied={hn.copyToast === d.commentId}
            regenerating={hn.regenInFlight === d.commentId}
            hint={hn.hint[d.commentId] || ""}
            onHint={(value) => hn.setHint({ ...hn.hint, [d.commentId]: value })}
            onCopy={() => hn.handleCopy(d)}
            onMarkReplied={() => hn.handleMarkReplied(d.commentId)}
            onRegenerate={() => hn.handleRegenerate(d)}
          />
        ))}
      </div>

      <footer className="hn-foot">
        Drafts are <strong>never</strong> auto-posted. The Copy button puts text on your clipboard; the Open HN button
        takes you to HN&apos;s reply form where YOU click submit.
      </footer>
    </div>
  );
}
