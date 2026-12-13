"use client";

import { useEffect, useState } from "react";
import { SEO_ACTION, SEO_KIND, withConsoleSession } from "@/app/lib/control/launch-shared";
import { ActionButton } from "../_ui/ActionButton";
import { Tile } from "../_ui/Tile";
import { startPollLoop } from "./poll-loop";

interface Job {
  id: number; kind: string; state: string; result: Record<string, unknown> | null;
  lastError: string | null; createdAt: string;
}
interface Section { error?: string; [k: string]: unknown }
interface Read {
  state: string; reason?: string;
  data?: { jobs: Job[]; metrics: { state: string; reason?: string; data?: Record<string, Section> } };
}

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

async function runAction(name: string, input: unknown): Promise<string | null> {
  const res = await withConsoleSession(fetch, () => fetch(`/api/control/actions/${name}`, {
    method: "POST", credentials: "same-origin",
    headers: { "content-type": "application/json" }, body: JSON.stringify({ input }),
  }));
  if (typeof res === "string") return res;
  if (res.ok) return null;
  const j = (await res.json().catch(() => ({}))) as { error?: string; reason?: string };
  return `${j.error ?? res.status}${j.reason ? `: ${j.reason}` : ""}`;
}

function Metrics({ m }: { m: NonNullable<Read["data"]>["metrics"] }) {
  const sec = (k: string): Section | null => (m.state === "ok" && m.data?.[k] && !m.data[k].error ? m.data[k] : null);
  const why = m.reason ?? "this section could not be read";
  const lat = sec("latency") as { completed?: number; push_to_result_s?: { p95: number | null } } | null;
  const fail = m.data?.failures as unknown;
  const sup = sec("suppressions") as { total?: number } | null;
  return (
    <div className="mc-grid">
      {lat ? (
        <Tile title="Push to result, p95 (14 d)" state="LIVE"
          value={lat.push_to_result_s?.p95 == null ? "n/a" : `${lat.push_to_result_s.p95} s`}>
          {lat.completed ?? 0} completed scans
        </Tile>
      ) : <Tile title="Push to result, p95 (14 d)" state="NOT CHECKED" reason={why} />}
      {Array.isArray(fail)
        ? <Tile title="Dead letters (last 10)" state={fail.length ? "FLAGGED" : "LIVE"} value={fail.length} />
        : <Tile title="Dead letters (last 10)" state="NOT CHECKED" reason={why} />}
      {sup
        ? <Tile title="Reviewer dismissals" state="LIVE" value={sup.total ?? 0} />
        : <Tile title="Reviewer dismissals" state="NOT CHECKED" reason={why} />}
    </div>
  );
}

/** Launch SEO & metrics companion inside the Community Launch saved view (ADR-038 Stage 5, GT-C.40). */
export function LaunchView() {
  const [read, setRead] = useState<Read | null>(null);
  const [gen, setGen] = useState(0);
  const [note, setNote] = useState<string | null>(null);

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

  const jobs = read?.data?.jobs ?? [];
  const seoJob = jobs.find((j) => j.kind === SEO_KIND);
  const seoDone = jobs.find((j) => j.kind === SEO_KIND && j.state === "done" && j.result);
  const busy = read !== null && inFlight(read);

  return (
    <section aria-label="Launch SEO and metrics">
      <h2>Launch SEO &amp; metrics</h2>
      {read === null || read.state === "not_checked" ? (
        <p className="mc-note" role="alert">NOT CHECKED: {read?.reason ?? "the launch read model did not answer"}</p>
      ) : null}
      {note ? <p className="mc-note" role="status">{note}</p> : null}
      <div className="mc-actions">
        <ActionButton label="Submit sitemap to search engines" action={SEO_ACTION} inputSha256=""
          role="operator" stepUp={false} onRun={() => act(SEO_ACTION, {}, "Submission queued")}
          disabledReason={busy ? "A launch job is running" : undefined} />
      </div>
      <p className="mc-note" role={seoJob?.state === "failed" ? "alert" : "status"}>
        {busy ? "Working: sitemap submission queued or running."
          : seoJob?.state === "failed" ? `Failed: ${seoJob.lastError ?? "sitemap submission failed"}`
            : seoDone ? `Last sitemap submission: ${seoDone.result?.urlCount ?? 0} URLs.`
              : "No sitemap submission recorded yet."}
      </p>
      {read?.data ? <Metrics m={read.data.metrics} /> : <p className="mc-note">NOT CHECKED: metrics need the launch read model.</p>}
    </section>
  );
}
