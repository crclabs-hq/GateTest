"use client";

import { useEffect, useState } from "react";
import { Mark } from "../_ui";
import { AuditFigures, AuthPosture, ChainCard, ControlsTable, Retention, SchemaPresence, type Snapshot } from "./ComplianceParts";
import "../overview/glass-parts.css";
import "./compliance.css";

/**
 * /admin/compliance: controls inventory, audit log activity, the hash chain
 * and admin lockout state, read only. The snapshot comes from one read of
 * /api/admin/compliance; every number on the page carries its own
 * not-checked state (ComplianceParts.tsx), and a source that was not read
 * says so instead of showing a zero.
 */
export default function CompliancePage() {
  const [data, setData] = useState<Snapshot | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const run = async () => {
      try {
        const res = await fetch("/api/admin/compliance", { credentials: "same-origin" });
        if (res.status === 401) {
          setError("Not authenticated — log in via /admin first.");
          return;
        }
        const json = await res.json();
        if (!res.ok || json.error) {
          setError(json.error || `HTTP ${res.status}`);
          return;
        }
        setData(json as Snapshot);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    };
    run();
  }, []);

  return (
    <main className="gt-admin-page gt-cp">
      <header className="gt-page-h">
        <h1>Controls inventory</h1>
        <p>An internal inventory of the controls this platform implements, hash-chained audit log activity, and admin lockout state. Read-only. It is not a certification or an audit attestation.</p>
      </header>

      {error && (
        <div role="alert" className="gt-a-banner" data-state="fail">
          <Mark kind="failed" />
          <span>
            <b>Not read.</b> {error}
          </span>
        </div>
      )}

      {!data && !error && (
        <p className="gt-loading" aria-busy="true">
          Reading the compliance snapshot…
        </p>
      )}

      {data?.notCheckedReason && (
        <div role="alert" className="gt-a-banner">
          <Mark kind="notrun" />
          <span>
            <b>Not checked.</b> {data.notCheckedReason}. Every count below is a placeholder, not a measurement.
          </span>
        </div>
      )}

      {data && (
        <>
          <section className="gt-panel gt-cp-figures" aria-label="Audit log activity">
            <div className="gt-panel-h">
              <h2>Audit log activity</h2>
              <span className="gt-read-stamp">audit_log</span>
            </div>
            <AuditFigures data={data} />
          </section>
          <div className="gt-a-grid">
            <ControlsTable data={data} />
            <div className="gt-a-stack">
              <AuthPosture data={data} />
              <SchemaPresence data={data} />
              <Retention data={data} />
            </div>
          </div>
          <ChainCard data={data} />
        </>
      )}
    </main>
  );
}
