import Link from "next/link";
import { controlSql, type Sql } from "@/app/lib/control/contracts";
import { storyIdOf } from "@/app/lib/control/launch-shared";
import {
  MENTION_STATES, readCollectorStatus, readLaunchThreadId, readMentions, readThread,
} from "@/app/lib/control/read/community";
import { LaunchView } from "../launch/LaunchView";
import { StatusDot } from "../_ui/StatusDot";
import { CommunityDraftPanel, CommunityTriage } from "./CommunityTriage";

export type CommunitySearch = { state?: string; source?: string; q?: string; item?: string; thread?: string; view?: string };

export async function CommunityView({
  search = {}, savedView, sql, now,
}: { search?: CommunitySearch; savedView?: "launch"; sql?: Sql | null; now?: Date }) {
  const db = sql === undefined ? controlSql() : sql;

  if (search.source && search.item) {
    const read = await readThread(db, search.source, search.item, { now });
    const item = read.data?.item ?? null;
    const related = read.data?.related ?? [];
    return (
      <>
        <div className="mc-topbar"><Link className="mc-link-btn" href="/admin/launch?view=community">Back to Mentions</Link></div>
        <h1 className="mc-h1">{item ? item.title || `${item.source} item ${item.itemId}` : "Mention thread"}</h1>
        {read.state === "not_checked" ? (
          <p className="mc-note" role="alert"><StatusDot state="NOT CHECKED" /> NOT CHECKED: {read.reason ?? "collector unavailable"}</p>
        ) : null}
        {read.state === "empty" ? <p className="mc-note" role="status">Mention not found.</p> : null}
        {item ? (
          <section className="mc-table-wrap"><div className="mc-table-empty">
            <p className="mc-note">
              <StatusDot state={item.state === "new" ? "FLAGGED" : "LIVE"} label={item.state} />{" "}
              {item.author} · {item.source} · {item.postedAt ?? "unknown time"}
            </p>
            <p>{item.bodyText}</p>
            <div className="mc-actions">
              {item.url ? (
                <a className="mc-link-btn" href={item.url} target="_blank" rel="noopener noreferrer nofollow">Open on source</a>
              ) : null}
              {item.repliedUrl ? (
                <a className="mc-link-btn" href={item.repliedUrl} target="_blank" rel="noopener noreferrer nofollow">Recorded reply</a>
              ) : null}
            </div>
            <CommunityTriage id={item.id} state={item.state} />
          </div></section>
        ) : null}
        {item ? (
          <CommunityDraftPanel
            mentionId={item.id} sourceUrl={item.url}
            drafts={read.data?.drafts ?? []} spendGuard={read.data?.spendGuard}
          />
        ) : null}
        {related.length > 0 ? (
          <div className="mc-table-wrap"><table className="mc-table">
            <thead><tr><th>Related in thread</th><th>Body</th></tr></thead>
            <tbody>{related.map((r) => (
              <tr key={r.id}>
                <td><strong>{r.author}</strong><div className="mc-note">{r.kind} · {r.state}</div></td>
                <td>{r.bodyText}</td>
              </tr>
            ))}</tbody>
          </table></div>
        ) : null}
      </>
    );
  }

  const isLaunch = savedView === "launch";
  const rawThread = typeof search.thread === "string" ? search.thread.trim() : "";
  const requestedThread = rawThread ? storyIdOf(rawThread) : null;
  const invalidThread = rawThread.length > 0 && requestedThread === null;
  const launchWatch = !rawThread && isLaunch ? await readLaunchThreadId(db) : null;
  const threadId = requestedThread != null
    ? String(requestedThread)
    : (launchWatch?.state === "ok" ? launchWatch.data ?? null : null);
  const skipFeed = invalidThread || (isLaunch && !rawThread && launchWatch?.state !== "ok");
  const read = skipFeed
    ? null
    : await readMentions(db, {
      state: search.state, source: search.source ?? (isLaunch ? "hn" : undefined),
      q: search.q, threadId: threadId ?? undefined, now,
    });
  const collector = read?.data?.collector
    ?? (launchWatch?.state === "not_checked"
      ? { state: "not_checked" as const, reason: launchWatch.reason ?? "launch thread watch unreadable", lastOkAt: null }
      : await readCollectorStatus(db, search.source ?? (isLaunch ? "hn" : undefined), now));
  const items = read?.data?.items ?? [];
  const unreadText = read?.state === "ok" && read.data ? read.data.unread : "not checked";
  const feedNotChecked = read?.state === "not_checked"
    ? read.reason
    : (launchWatch?.state === "not_checked"
      ? launchWatch.reason
      : (collector.state === "not_checked" ? collector.reason : null));
  const emptyMessage = invalidThread
    ? "Invalid thread id; enter a numeric HN story id or https://news.ycombinator.com/item?id= URL."
    : (isLaunch && !rawThread && launchWatch?.state === "empty"
      ? "No launch thread-watch is configured in community_queries."
      : (feedNotChecked ? "Collector is NOT CHECKED; mentions cannot be declared empty." : "No new mentions."));

  return (
    <>
      <div className="mc-topbar">
        {isLaunch
          ? <Link className="mc-link-btn" href="/admin/launch?view=community">All Community mentions</Link>
          : <Link className="mc-link-btn" href="/admin/launch">Launch saved view</Link>}
      </div>
      <h1 className="mc-h1">{isLaunch ? "Launch" : "Community"}</h1>
      <p className="mc-sub">
        {isLaunch
          ? `Launch thread saved view inside Community${threadId ? ` (thread ${threadId})` : ""}. `
            + "Replies on the watched launch thread appear here even without naming GateTest; nothing posts externally."
          : `Mentions monitor (unread: ${unreadText}). Escaped plain text only; nothing posts externally.`}
      </p>
      {invalidThread ? (
        <p className="mc-note" role="alert">Invalid thread id; enter a numeric HN story id or news.ycombinator.com/item URL.</p>
      ) : null}
      {feedNotChecked ? (
        <section className="mc-tile" data-state="NOT CHECKED" role="alert">
          <div className="mc-tile-head"><h2 className="mc-tile-title">Collector status</h2><StatusDot state="NOT CHECKED" /></div>
          <p className="mc-tile-reason">NOT CHECKED: {feedNotChecked}</p>
        </section>
      ) : (
        <p className="mc-note" role="status">
          <StatusDot state="LIVE" label="CHECKED" /> Last poll OK: {collector.lastOkAt ?? "unknown"}
        </p>
      )}
      <form method="get" action="/admin/launch" className="mc-actions" aria-label="Filter mentions">
        {!isLaunch ? <input type="hidden" name="view" value="community" /> : null}
        {isLaunch ? (
          <input name="thread" className="mc-input" defaultValue={rawThread || threadId || ""}
            placeholder="Launch HN story id" aria-label="Launch thread" />
        ) : null}
        <select name="state" className="mc-input" defaultValue={search.state ?? ""} aria-label="State filter">
          <option value="">All states</option>
          {MENTION_STATES.map((s) => <option key={s} value={s}>{s}</option>)}
        </select>
        {!isLaunch ? (
          <input name="source" className="mc-input" defaultValue={search.source ?? ""}
            placeholder="Source (hn)" aria-label="Source filter" />
        ) : null}
        <input name="q" className="mc-input" defaultValue={search.q ?? ""} placeholder="Search text or query" aria-label="Query filter" />
        <button type="submit" className="mc-btn">Filter</button>
      </form>
      <div className="mc-table-wrap">
        {items.length === 0 ? (
          <p className="mc-table-empty" role={invalidThread ? "alert" : "status"}>{emptyMessage}</p>
        ) : (
          <div className="mc-table-scroll"><table className="mc-table">
            <thead><tr><th>State</th><th>Mention</th><th>Triage</th></tr></thead>
            <tbody>{items.map((m) => (
              <tr key={m.id}>
                <td>
                  <StatusDot state={m.state === "new" ? "FLAGGED" : "LIVE"} label={m.state} />
                  <div className="mc-note">{m.source} · {m.kind}</div>
                </td>
                <td>
                  <div><strong>{m.author}</strong>{m.title ? ` — ${m.title}` : ""}</div>
                  <p>{m.bodyText}</p>
                  <div className="mc-note">
                    <Link className="mc-link-btn"
                      href={`/admin/launch?view=community&source=${encodeURIComponent(m.source)}&item=${encodeURIComponent(m.itemId)}`}>
                      Open thread
                    </Link>
                    {m.url ? (
                      <> <a className="mc-link-btn" href={m.url} target="_blank" rel="noopener noreferrer nofollow">Open source</a></>
                    ) : null}
                  </div>
                </td>
                <td><CommunityTriage id={m.id} state={m.state} compact /></td>
              </tr>
            ))}</tbody>
          </table></div>
        )}
      </div>
      {isLaunch ? <LaunchView /> : null}
    </>
  );
}
