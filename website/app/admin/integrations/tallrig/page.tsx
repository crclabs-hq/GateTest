"use client";

/**
 * /admin/integrations/tallrig — the last 50 signed push events Tallrig has
 * sent to POST /api/integrations/tallrig/events (issue #672): deploy.started,
 * deploy.finished (sha + shaSource), job.failed, secret.rotated. Reads
 * GET /api/admin/integrations/tallrig (admin-gated). Signed-out users never
 * see this page's data — the API 401s and the page shows a sign-in prompt,
 * same pattern as /admin/feedback.
 */

import { useEffect, useState } from "react";
import { Mark, RelativeTime } from "../../_ui";
import "../screens.css";

interface TallrigEvent {
  dedupeKey: string;
  type: string | null;
  keyId: string | null;
  sha: string | null;
  shaSource: string | null;
  name: string | null;
  receivedAt: string;
}

interface Payload {
  ok: boolean;
  events?: TallrigEvent[];
  generatedAt?: string;
  error?: string;
  /** The event ledger could not be read — the list is unknown, not empty. */
  notChecked?: boolean;
}

export default function AdminTallrigIntegrationPage() {
  const [data, setData] = useState<Payload | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/admin/integrations/tallrig", { cache: "no-store" });
        let json: Payload = { ok: false };
        try {
          json = (await res.json()) as Payload;
        } catch { /* error-ok — non-JSON body; reported below with res.status */ }
        if (cancelled) return;
        if (res.status === 401) setError("Not signed in as admin. Sign in at /admin first.");
        else if (json.notChecked) setError(`Not checked — HTTP ${res.status}: ${json.error || "event ledger not readable"}`);
        else if (!res.ok || !json.ok || !Array.isArray(json.events)) {
          setError(`HTTP ${res.status}: ${json.error || res.statusText || "unexpected response"}`);
        }
        else setData(json);
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : "Network error");
      }
    })();
    return () => { cancelled = true; };
  }, []);

  // "Not checked" is not a failure: the server answered that it could not read
  // its ledger (cannot tell, dashed, a ring). Anything else is a failed read.
  const cannotTell = error !== null && error.startsWith("Not checked");

  return (
    <div className="gt-scr gt-stack">
      <header className="gt-page-h">
        <div>
          <h1>Tallrig push events</h1>
          <p>
            Signed push events from the Tallrig tenant: deploy.started, deploy.finished, job.failed,
            secret.rotated. Delivered to POST /api/integrations/tallrig/events.
          </p>
        </div>
        <a href="/admin" className="gt-link">Back to admin</a>
      </header>

      {error && (
        <div className="gt-note" role={cannotTell ? "status" : "alert"} data-state={cannotTell ? "cannot-tell" : "failed"}>
          <Mark kind={cannotTell ? "notrun" : "failed"} />
          <span>
            <b>{cannotTell ? "Cannot tell" : "Failed"}</b>: {error.replace(/[.\s]+$/, "")}. No event list is shown because none was read.
          </span>
        </div>
      )}
      {!error && !data && <p className="gt-loading" role="status">Loading…</p>}

      {data?.events && (
        <section className="gt-panel" aria-labelledby="tallrig-events-h">
          <div className="gt-panel-h">
            <h2 id="tallrig-events-h">Events</h2>
            <span className="gt-read-stamp">
              last 50{data.generatedAt ? <> · <RelativeTime value={data.generatedAt} prefix="read" /></> : null}
            </span>
          </div>
          <div className="gt-panel-b">
            <EventsTable events={data.events} />
          </div>
        </section>
      )}
    </div>
  );
}

/** The ledger as ruled rows. An empty list is a read that worked and found nothing. */
function EventsTable({ events }: { events: TallrigEvent[] }) {
  return (
    <div className="gt-ruled-wrap" role="region" aria-label="Tallrig push events" tabIndex={0}>
      <table className="gt-ruled" data-stack>
        <thead>
          <tr>
            <th scope="col">Received</th>
            <th scope="col">Type</th>
            <th scope="col">Key id</th>
            <th scope="col">Sha</th>
            <th scope="col">Sha source</th>
            <th scope="col">Name</th>
          </tr>
        </thead>
        <tbody>
          {events.length === 0 && (
            <tr>
              <td className="gt-nr" colSpan={6}>
                <span><Mark kind="pass" />No push events recorded yet. The ledger was read and holds none.</span>
              </td>
            </tr>
          )}
          {events.map((e) => (
            <tr key={e.dedupeKey}>
              <td data-label="Received"><RelativeTime value={e.receivedAt} /></td>
              <td data-label="Type">
                {e.type ? (
                  <span className="gt-pill" data-finding={e.type === "job.failed" ? "" : undefined}>
                    {e.type === "job.failed" ? <Mark kind="blocker" /> : null}
                    {e.type}
                  </span>
                ) : "—"}
              </td>
              <td className="gt-m gt-dim" data-label="Key id">{e.keyId ?? "—"}</td>
              <td className="gt-m gt-dim" data-label="Sha">{e.sha ? e.sha.slice(0, 7) : "—"}</td>
              <td className="gt-m gt-dim" data-label="Sha source">{e.shaSource ?? "—"}</td>
              <td className="gt-m gt-dim" data-label="Name">{e.name ?? "—"}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );
}
