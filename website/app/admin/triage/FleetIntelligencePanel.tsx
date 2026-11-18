"use client";

import { useState, useEffect } from "react";
import { Mark, RelativeTime } from "../_ui";

interface FleetSignature {
  module_name: string;
  occurrences: number;
  affected_repos: number;
  total_issues: number;
  last_seen?: string;
}

interface FleetData {
  signatures: FleetSignature[];
  scansAnalyzed: number;
  generatedAt: string;
  note?: string;
  error?: string;
}

function fmtModule(name: string): string {
  return name
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/^[a-z]/, (c) => c.toUpperCase());
}

export function FleetIntelligencePanel() {
  const [loading, setLoading] = useState(true);
  const [data, setData] = useState<FleetData | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      try {
        const res = await fetch("/api/admin/fleet-intelligence", { credentials: "same-origin" });
        if (cancelled) return;
        if (res.status === 401) { setError("HTTP 401: not authenticated — sign in at /admin."); return; }
        let json: FleetData | null = null;
        try {
          json = await res.json() as FleetData;
        } catch { /* error-ok — non-JSON body; reported below with res.status */ }
        if (cancelled) return;
        if (!res.ok || !json || json.error) {
          setError(`HTTP ${res.status}: ${json?.error || res.statusText || "fleet data unavailable"}`);
          return;
        }
        setData(json);
      } catch (err) {
        if (!cancelled) setError(`Fleet data unavailable: ${err instanceof Error ? err.message : "network error"}`);
      } finally {
        if (!cancelled) setLoading(false);
      }
    })();
    return () => { cancelled = true; };
  }, []);

  const stamp = loading ? "reading" : error ? "not read" : data?.note ? "not checked" : data ? `${data.scansAnalyzed} scans analysed · last 30 days` : "not read";
  return (
    <section className="gt-panel gt-tr-fleet" aria-labelledby="gt-tr-fleet-h" aria-busy={loading || undefined}>
      <div className="gt-panel-h">
        <h2 id="gt-tr-fleet-h">Fleet Intelligence</h2>
        <span className="gt-read-stamp">{stamp}</span>
      </div>
      <div className="gt-a-b">
        {loading ? (
          <p className="gt-loading">Reading the fleet signatures…</p>
        ) : error ? (
          <p role="alert" className="gt-fail">
            <b className="gt-state-t">Failed to read.</b> {error} No number is shown because none was read.
          </p>
        ) : data?.note ? (
          // The route answers with a `note` when it could not look (e.g. the scan
          // history table is missing). That is "not checked", not "no fleet data".
          <p role="status" className="gt-a-none">
            <Mark kind="notrun" />
            <span>Not checked — {data.note}</span>
          </p>
        ) : !data || data.signatures.length === 0 ? (
          <p className="gt-a-none">
            <Mark kind="notrun" />
            <span>No fleet data yet. It appears once customers have completed scans in the last 30 days.</span>
          </p>
        ) : (
          <div className="gt-a-tw gt-tr-fleet-tw">
            <table className="gt-a-tbl">
              <caption className="gt-a-hint">Top vulnerability signatures across all customer scans, by number of scans</caption>
              <thead>
                <tr>
                  <th scope="col">#</th>
                  <th scope="col">Signature</th>
                  <th scope="col">Scans</th>
                  <th scope="col">Repos</th>
                  <th scope="col">Last seen</th>
                </tr>
              </thead>
              <tbody>
                {data.signatures.map((sig, i) => (
                  <tr key={sig.module_name}>
                    <td className="gt-a-m">{i + 1}</td>
                    <th scope="row">{fmtModule(sig.module_name)}</th>
                    <td className="gt-a-m">{sig.occurrences}</td>
                    <td className="gt-a-m">{sig.affected_repos}</td>
                    <td>{sig.last_seen ? <RelativeTime value={sig.last_seen} /> : <span className="gt-a-hint">not recorded</span>}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </section>
  );
}
