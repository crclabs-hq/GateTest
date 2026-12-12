"use client";

import { useEffect, useState } from "react";
import { copyText } from "@/app/lib/clipboard";
import { stableStringify } from "@/app/lib/control/canonical";
import {
  DRAFT_ACTION, DRAFT_KIND, mayClaimNoNewComments, normalizeDraft, normalizePoll, POLL_ACTION, pollsOfStory, SEO_ACTION, SEO_KIND, withConsoleSession,
} from "@/app/lib/control/launch-shared";
import { ActionButton } from "../_ui/ActionButton";
import { Tile } from "../_ui/Tile";
import { startPollLoop } from "./poll-loop";

interface Job { id: number; kind: string; state: string; storyId: number | null; result: Record<string, unknown> | null; lastError: string | null; createdAt: string }
interface Draft { commentId: number; author: string; text: string; parentAuthor: string | null; parentText: string | null; hnReplyUrl: string; draft: string; model: string | null; error?: string }
interface Section { error?: string; [k: string]: unknown }
interface Read { state: string; reason?: string; data?: { jobs: Job[]; metrics: { state: string; reason?: string; data?: Record<string, Section> } } }

const SEEN_KEY = "gatetest:hn-launch:seenIds";
const STORY_KEY = "gatetest:hn-launch:storyId";
const inFlight = (r: Read) => r.state === "ok" && (r.data?.jobs ?? []).some((j) => j.state === "queued" || j.state === "running");

async function readLaunch(): Promise<Read> {
  const res = await withConsoleSession(fetch, () => fetch("/api/control/launch", { credentials: "same-origin", cache: "no-store" }));
  if (typeof res === "string") return { state: "not_checked", reason: res };
  if (res.status === 401 || res.status === 403) {
    const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
    return { state: "not_checked", reason: `${j.error ?? res.status}${j.reason ? `: ${j.reason}` : ""}` };
  }
  return (await res.json()) as Read;
}

/** POST one action; null means it was accepted, otherwise the server's own words. */
async function runAction(name: string, input: unknown): Promise<string | null> {
  const res = await withConsoleSession(fetch, () => fetch(`/api/control/actions/${name}`, {
    method: "POST", credentials: "same-origin", headers: { "content-type": "application/json" }, body: JSON.stringify({ input }),
  }));
  if (typeof res === "string") return res;
  if (res.ok) return null;
  const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  return `${j.error ?? res.status}${j.reason ? `: ${j.reason}` : ""}`;
}

/** The sha256 the step-up grant is bound to: the canonical form of exactly the input the action will run with. */
function useInputSha(input: unknown): string {
  const [hashed, setHashed] = useState({ body: "", sha: "" });
  const body = input === null ? "" : stableStringify(input);
  useEffect(() => {
    if (!body) return undefined;
    let live = true;
    crypto.subtle.digest("SHA-256", new TextEncoder().encode(body)).then((b) => {
      if (live) setHashed({ body, sha: Array.from(new Uint8Array(b), (x) => x.toString(16).padStart(2, "0")).join("") });
    });
    return () => { live = false; };
  }, [body]);
  return hashed.body === body ? hashed.sha : "";
}

function Redraft({ d, onRun }: { d: Draft; onRun: (input: unknown) => void }) {
  const [hint, setHint] = useState("");
  const input = normalizeDraft({ commentId: d.commentId, commentText: d.text, commentAuthor: d.author, parentText: d.parentText, parentAuthor: d.parentAuthor, hint });
  const sha = useInputSha(input);
  return (
    <div className="mc-field">
      <label>
        Redraft hint (optional)
        <input className="mc-input" value={hint} maxLength={300} onChange={(e) => setHint(e.target.value)} placeholder="shorter, more technical" />
      </label>
      <ActionButton label="Redraft" action={DRAFT_ACTION} inputSha256={sha} role="operator" stepUp onRun={() => onRun(input)} disabledReason={sha ? undefined : "Preparing the step-up binding"} />
    </div>
  );
}

function DraftCard({ d, onSeen, onRedraft }: { d: Draft; onSeen: () => void; onRedraft: (input: unknown) => void }) {
  const [copied, setCopied] = useState("");
  return (
    <section className="mc-tile" aria-label={`Comment ${d.commentId} by ${d.author}`}>
      <h3 className="mc-tile-title">{d.author} wrote</h3>
      <p>{d.text}</p>
      <h3 className="mc-tile-title">Draft reply (never posted from here)</h3>
      {d.error ? <p className="mc-note" role="alert">NOT CHECKED: no draft, {d.error}</p> : <p>{d.draft}</p>}
      <div className="mc-actions">
        <button type="button" className="mc-btn" disabled={!d.draft} onClick={async () => { const r = await copyText(d.draft); setCopied(r.ok ? "Copied" : "Copy failed"); }}>Copy draft</button>
        <a className="mc-link-btn" href={d.hnReplyUrl} target="_blank" rel="noopener noreferrer">Open HN reply form</a>
        <button type="button" className="mc-btn" onClick={onSeen}>Mark replied</button>
      </div>
      {copied ? <p className="mc-note" role="status">{copied}</p> : null}
      <Redraft d={d} onRun={onRedraft} />
    </section>
  );
}

function Metrics({ m }: { m: NonNullable<Read["data"]>["metrics"] }) {
  const sec = (k: string): Section | null => (m.state === "ok" && m.data?.[k] && !m.data[k].error ? m.data[k] : null);
  const why = m.reason ?? "this section could not be read";
  const lat = sec("latency") as { completed?: number; push_to_result_s?: { p95: number | null } } | null;
  const fail = m.data?.failures as unknown;
  const sup = sec("suppressions") as { total?: number } | null;
  return (
    <div className="mc-grid">
      {lat ? <Tile title="Push to result, p95 (14 d)" state="LIVE" value={lat.push_to_result_s?.p95 == null ? "n/a" : `${lat.push_to_result_s.p95} s`}>{lat.completed ?? 0} completed scans</Tile>
        : <Tile title="Push to result, p95 (14 d)" state="NOT CHECKED" reason={why} />}
      {Array.isArray(fail) ? <Tile title="Dead letters (last 10)" state={fail.length ? "FLAGGED" : "LIVE"} value={fail.length} />
        : <Tile title="Dead letters (last 10)" state="NOT CHECKED" reason={why} />}
      {sup ? <Tile title="Reviewer dismissals" state="LIVE" value={sup.total ?? 0} />
        : <Tile title="Reviewer dismissals" state="NOT CHECKED" reason={why} />}
    </div>
  );
}

export function LaunchView() {
  const [read, setRead] = useState<Read | null>(null);
  const [gen, setGen] = useState(0);
  const [story, setStory] = useState("");
  const [seen, setSeen] = useState<number[]>([]);
  const [note, setNote] = useState<string | null>(null);

  useEffect(() => {
    setStory(window.localStorage.getItem(STORY_KEY) ?? "");
    try { setSeen(JSON.parse(window.localStorage.getItem(SEEN_KEY) ?? "[]") as number[]); } catch { setSeen([]); /* error-ok: an unreadable seen set means nothing is seen yet */ }
  }, []);

  // One refresh loop per "gen"; it ends itself when nothing is in flight, and cleanup stops it on unmount or restart (KI 134).
  useEffect(() => {
    const loop = startPollLoop({ load: readLaunch, onData: (d) => setRead(d as Read | null), keepGoing: (d) => inFlight(d as Read) });
    return () => loop.stop();
  }, [gen]);

  const act = async (name: string, input: unknown, done: string) => {
    setNote(null);
    const err = await runAction(name, input);
    setNote(err ? `Refused: ${err}` : done);
    if (!err) setGen((g) => g + 1);
  };
  const markSeen = (id: number) => {
    const next = Array.from(new Set([...seen, id]));
    setSeen(next);
    window.localStorage.setItem(SEEN_KEY, JSON.stringify(next));
  };

  const pollInput = normalizePoll({ story, seen });
  const pollSha = useInputSha(pollInput);
  const jobs = read?.data?.jobs ?? [];
  const done = (kind: string) => jobs.filter((j) => j.kind === kind && j.state === "done" && j.result);
  const { latest, poll: polled } = pollsOfStory(jobs, story);
  const redrafts = new Map<number, Record<string, unknown>>();
  for (const j of done(DRAFT_KIND).reverse()) redrafts.set(Number(j.result?.commentId), j.result as Record<string, unknown>);
  const poll = polled?.result as { drafts?: Draft[]; storyMeta?: { title?: string; points?: number }; stats?: { totalCommentsInThread: number; overPerPollCap: number }; polledAt?: string } | undefined;
  const drafts = (poll?.drafts ?? []).filter((d) => !seen.includes(d.commentId)).map((d) => {
    const r = redrafts.get(d.commentId);
    return r ? { ...d, draft: String(r.draft), model: String(r.model), error: undefined } : d;
  });
  const busy = read !== null && inFlight(read);

  return (
    <>
      <h1 className="mc-h1">Launch</h1>
      <p className="mc-sub">Watch a Show HN thread and review drafted replies. Nothing here posts to HN. Polling and redrafting spend the server key, so each asks for a fresh step-up.</p>
      {read === null || read.state === "not_checked" ? <p className="mc-note" role="alert">NOT CHECKED: {read?.reason ?? "the launch read model did not answer"}</p> : null}
      {note ? <p className="mc-note" role="status">{note}</p> : null}
      <div className="mc-field">
        <label>
          HN item id or URL
          <input className="mc-input" value={story} onChange={(e) => { setStory(e.target.value); window.localStorage.setItem(STORY_KEY, e.target.value); }} placeholder="43210000 or https://news.ycombinator.com/item?id=43210000" />
        </label>
      </div>
      <div className="mc-actions">
        <ActionButton label="Poll thread" action={POLL_ACTION} inputSha256={pollSha} role="operator" stepUp onRun={() => act(POLL_ACTION, pollInput, "Poll queued")}
          disabledReason={!pollInput ? "Enter an HN item id or URL" : busy ? "A launch job is running" : pollSha ? undefined : "Preparing the step-up binding"} />
        <ActionButton label="Submit sitemap to search engines" action={SEO_ACTION} inputSha256="" role="operator" stepUp={false} onRun={() => act(SEO_ACTION, {}, "Submission queued")} disabledReason={busy ? "A launch job is running" : undefined} />
      </div>
      <p className="mc-note" role="status">
        {busy ? "Working: a launch job is queued or running." : latest?.state === "failed" ? `Failed: ${latest.lastError ?? "the job did not finish"}`
          : poll ? `Last poll ${poll.polledAt ?? ""}: ${poll.storyMeta?.title ?? "thread"}, ${poll.stats?.totalCommentsInThread ?? 0} comments, ${poll.stats?.overPerPollCap ?? 0} more waiting for the next poll.`
            : "Not read: this thread has not been polled yet."}
        {done(SEO_KIND)[0] ? ` Last sitemap submission: ${done(SEO_KIND)[0].result?.urlCount ?? 0} URLs.` : ""}
      </p>
      {mayClaimNoNewComments({ latest, poll: polled, visibleCount: drafts.length, busy }) ? <p className="mc-note">No new comments to reply to.</p> : null}
      {drafts.map((d) => <DraftCard key={d.commentId} d={d} onSeen={() => markSeen(d.commentId)} onRedraft={(i) => act(DRAFT_ACTION, i, "Redraft queued")} />)}
      <h2>Launch metrics</h2>
      {read?.data ? <Metrics m={read.data.metrics} /> : <p className="mc-note">NOT CHECKED: metrics need the launch read model.</p>}
    </>
  );
}
