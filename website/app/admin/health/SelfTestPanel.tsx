"use client";

/**
 * The self-test panel on /admin/health (admin PR #6, proof 6).
 *
 * The run is the owner's click, never on load: it makes live calls to the
 * database, the git host, payments and the AI provider (a one-token request
 * that costs money). Before a run every row reads "◌ Not run yet" and the
 * one primary action is "Run self-test" — the old page drew a green button
 * and a pending list that read as progress before anything had run.
 *
 * The read goes through adminFetch (three states). A failed run shows the
 * failure and keeps the last good run below it, labelled as such — never as
 * if it were current. Rows are disclosure buttons (aria-expanded), not
 * clickable divs.
 */

import Link from "next/link";
import { useCallback, useEffect, useId, useRef, useState } from "react";
import { adminFetch, type AdminRead } from "../../lib/admin-fetch";
import { CopyButton, FailedState, Mark, RelativeTime, StatusLabel, useNow } from "../_ui";
import { headlineOf, parseSelfTestReport, readyLineOf, reportMarkdown, rowText, rowsOf, type Row, type SelfTestReport } from "./self-test";

const ENDPOINT = "/api/admin/health";
/** The route answers within its per-check ceiling (12 s) plus overhead; its own limit is 60 s. */
const RUN_TIMEOUT_MS = 45_000;

type Failed = Extract<AdminRead<unknown>, { state: "failed" | "cannot-tell" }>;
interface Good {
  report: SelfTestReport;
  at: number;
}

function CheckRow({ row, open, onToggle }: { row: Row; open: boolean; onToggle: () => void }) {
  const regionId = useId();
  const more = Boolean(row.detail || row.fix);
  const head = (
    <>
      <StatusLabel kind={row.mark} className="gt-check-w">
        {row.word}
      </StatusLabel>
      <span className="gt-check-l">{row.label}</span>
      {row.detail && !open ? <span className="gt-check-d">{row.detail}</span> : null}
      {typeof row.duration === "number" ? <span className="gt-check-t">{row.duration} ms</span> : null}
    </>
  );
  return (
    <li className="gt-check" data-check={row.id} data-state={row.state} data-mark={row.mark}>
      {more ? (
        <button type="button" className="gt-check-h" aria-expanded={open} aria-controls={regionId} onClick={onToggle}>
          {head}
        </button>
      ) : (
        <div className="gt-check-h">{head}</div>
      )}
      {more ? (
        <div id={regionId} className="gt-check-b" hidden={!open}>
          {row.detail ? (
            <>
              <h3>Detail</h3>
              <p className="gt-mono">{row.detail}</p>
            </>
          ) : null}
          {row.fix ? (
            <>
              <h3>How to fix</h3>
              <p>{row.fix}</p>
            </>
          ) : null}
          <CopyButton text={rowText(row)} ariaLabel={`Copy the ${row.label} result`} />
        </div>
      ) : null}
    </li>
  );
}

function CheckList({ report }: { report: SelfTestReport | null }) {
  const rows = rowsOf(report);
  // Failing and warning rows open by default; the owner can close them. A new
  // run remounts the list (keyed on the run), so the defaults apply afresh.
  const [toggled, setToggled] = useState<Record<string, boolean>>({});
  const isOpen = (r: Row) => toggled[r.id] ?? (r.state === "fail" || r.state === "warn");
  return (
    <ul className="gt-checks" aria-label="Self-test checks">
      {rows.map((r) => (
        <CheckRow key={r.id} row={r} open={isOpen(r)} onToggle={() => setToggled((t) => ({ ...t, [r.id]: !isOpen(r) }))} />
      ))}
    </ul>
  );
}

function Running({ since }: { since: number }) {
  const now = useNow();
  const s = now === null ? 0 : Math.max(0, Math.floor((now - since) / 1000));
  return <p className="gt-loading">Running ({s} s) — each check has up to 12 s</p>;
}

function ReportBody({ report }: { report: SelfTestReport }) {
  const ready = readyLineOf(report);
  return (
    <>
      <p className="gt-health-ready" data-mark={ready.mark}>
        <StatusLabel kind={ready.mark}>{ready.text}</StatusLabel>
        {report.ready ? null : (
          <>
            {" "}
            · <Link href="/admin/secrets">Set them at /admin/secrets</Link>
          </>
        )}
      </p>
      <CheckList key={`${report.generated_at}|${report.fingerprint}`} report={report} />
      <p className="gt-health-meta">
        <span className="gt-mono">{report.duration} ms</span> · fingerprint <span className="gt-mono">{report.fingerprint}</span>
      </p>
    </>
  );
}

export function SelfTestPanel() {
  const headingId = useId();
  const [running, setRunning] = useState<number | null>(null);
  const [failed, setFailed] = useState<Failed | null>(null);
  const [good, setGood] = useState<Good | null>(null);
  const abort = useRef<AbortController | null>(null);
  useEffect(() => () => abort.current?.abort(), []);

  const run = useCallback(async () => {
    if (abort.current) return;
    const controller = new AbortController();
    abort.current = controller;
    setRunning(Date.now());
    const read = await adminFetch(ENDPOINT, { timeoutMs: RUN_TIMEOUT_MS, signal: controller.signal });
    abort.current = null;
    if (read === null) return;
    setRunning(null);
    const report = read.state === "ok" ? parseSelfTestReport(read.data) : null;
    if (read.state === "ok" && report) {
      setGood({ report, at: read.meta.at });
      setFailed(null);
    } else if (read.state === "ok") {
      setFailed({ state: "failed", kind: "unreadable", message: "The answer was not a self-test report", meta: read.meta });
    } else {
      setFailed(read);
    }
  }, []);

  const state = running !== null && !good && !failed ? "loading" : failed ? "failed" : good ? "ok" : "not-run";
  const head = failed ? null : headlineOf(good?.report ?? null);

  return (
    <section className="gt-panel gt-selftest" data-state={state} aria-labelledby={headingId} aria-busy={running !== null || undefined}>
      <div className="gt-panel-h">
        <h2 id={headingId}>Self-test</h2>
        <span className="gt-read-stamp" data-state={state}>
          {state === "not-run" && (
            <>
              <Mark kind="notrun" />
              <b>Not run yet</b>
            </>
          )}
          {state === "loading" && "Running"}
          {state === "ok" && good && <RelativeTime value={good.at} prefix="Read" />}
          {state === "failed" && failed && (
            <>
              <Mark kind="failed" />
              <b>Failed</b> · <RelativeTime value={failed.meta.at} />
            </>
          )}
          {running !== null && state !== "loading" ? " · running again" : null}
        </span>
      </div>
      <div className="gt-panel-b">
        <div className="gt-selftest-bar">
          {head ? (
            <p className="gt-health-verdict" data-mark={head.mark}>
              <StatusLabel kind={head.mark}>{head.text}</StatusLabel>
            </p>
          ) : (
            <p className="gt-health-verdict" data-mark="failed">
              <StatusLabel kind="failed">The self-test could not be read</StatusLabel>
            </p>
          )}
          <div className="gt-selftest-acts">
            <button type="button" className="gt-admin-btn gt-admin-btn-primary" onClick={() => void run()} disabled={running !== null}>
              {running !== null ? "Running…" : good || failed ? "Run again" : "Run self-test"}
            </button>
            {good && !failed ? <CopyButton text={reportMarkdown(good.report)} label="Copy report" ariaLabel="Copy the self-test report as Markdown" /> : null}
          </div>
        </div>
        {running !== null ? <Running since={running} /> : null}
        {failed && failed.state === "failed" ? (
          <FailedState what="the self-test" read={failed} consequence="No check is shown as run because none was read." onRetry={() => void run()} />
        ) : null}
        {failed && failed.state === "cannot-tell" ? (
          <p className="gt-cannot">Cannot tell — {failed.reason}</p>
        ) : null}
        {!good && !failed ? <CheckList report={null} /> : null}
        {good && !failed ? <ReportBody report={good.report} /> : null}
        {good && failed ? (
          <div className="gt-lastknown" role="group" aria-label="Last good run">
            <div className="gt-lastknown-h">
              Last good run <RelativeTime value={good.at} /> — shown for reference, not current
            </div>
            <ReportBody report={good.report} />
          </div>
        ) : null}
      </div>
      <div className="gt-def">
        Each check runs live, in parallel, under its own 12 s ceiling; one that does not answer reads Failing, and one the
        report leaves out reads Not checked, which is never a pass. Ready means every required variable is set, the same definition
        as the Overview.
      </div>
    </section>
  );
}
