/**
 * The cards of /admin/compliance on the glossy kit: glass cards with a header
 * row (title left, source and read time right), ruled tables, state marks
 * with words. Every number carries its own not-checked state: a count whose
 * query failed is "Cannot tell" with the reason, never a zero.
 *
 * Presentation only. The snapshot is lib/compliance-status.ts (one
 * definition of the payload); nothing here reads or decides.
 */

import type { ReactNode } from "react";
import type { ComplianceSnapshot, ControlStatus } from "../../lib/compliance-status";
import { Mark, Stat, StatStrip, StatusLabel } from "../_ui";
import type { MarkKind } from "../_ui/marks";

export type Snapshot = ComplianceSnapshot;

/** A glass card: title left, what it was read from right, then the body. */
export function Card({ title, stamp, className, children }: { title: string; stamp?: ReactNode; className?: string; children: ReactNode }) {
  return (
    <section className={className ? `gt-panel ${className}` : "gt-panel"} aria-label={title}>
      <div className="gt-panel-h">
        <h2>{title}</h2>
        {stamp ? <span className="gt-read-stamp">{stamp}</span> : null}
      </div>
      {children}
    </section>
  );
}

/** One row saying what was not read and why, ring mark first (DESIGN.md section 8). */
export function NotRead({ cols, children }: { cols: number; children: ReactNode }) {
  return (
    <tr>
      <td className="gt-a-nr" colSpan={cols}>
        <span className="gt-a-none">
          <Mark kind="notrun" />
          <span>{children}</span>
        </span>
      </td>
    </tr>
  );
}

// Control status: in place passed (blue circle), manual is not checked by this
// page (hollow ring, a neutral word, never amber: it is not a finding), an open
// item is a gap (the found square, amber).
const CONTROL_MARK: Record<ControlStatus["status"], { mark: MarkKind; word: string }> = {
  in_place: { mark: "pass", word: "In place" },
  manual: { mark: "notrun", word: "Manual" },
  open: { mark: "blocker", word: "Open item" },
};

export function ControlsTable({ data }: { data: Snapshot }) {
  return (
    <Card title="Controls inventory" stamp={<>snapshot {new Date(data.generatedAt).toUTCString()}</>} className="gt-cp-controls">
      <div className="gt-a-tw" tabIndex={0} role="region" aria-label="Controls inventory table, scrolls sideways">
        <table className="gt-a-tbl">
          <thead>
            <tr>
              <th scope="col">ID</th>
              <th scope="col">Framework</th>
              <th scope="col">Control</th>
              <th scope="col">Status</th>
              <th scope="col">Evidence</th>
            </tr>
          </thead>
          <tbody>
            {data.controls.length === 0 ? (
              <NotRead cols={5}>The snapshot lists no controls, so none was checked.</NotRead>
            ) : (
              data.controls.map((c) => (
                <tr key={c.id}>
                  <td className="gt-a-m">{c.id}</td>
                  <td>
                    <span className="gt-a-pill">{c.framework}</span>
                  </td>
                  <td>{c.name}</td>
                  <td>
                    <StatusLabel kind={CONTROL_MARK[c.status].mark}>{CONTROL_MARK[c.status].word}</StatusLabel>
                  </td>
                  <td className="gt-a-m">{c.evidence}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function AuditFigures({ data }: { data: Snapshot }) {
  const reason = data.audit.countsNotCheckedReason;
  const fig = (label: string, n: number) =>
    reason ? <Stat state="cannot-tell" label={label} detail={reason} /> : <Stat label={label} value={n.toLocaleString()} detail="audit_log rows" />;
  return (
    <div className="gt-a-plate gt-cp-plate">
      <StatStrip label="Audit log activity">
        {fig("Total events", data.audit.totalEvents)}
        {fig("Last 30 days", data.audit.last30Days)}
        {fig("Last 24 hours", data.audit.last24Hours)}
        {fig("Distinct actors / 30d", data.audit.distinctActorsLast30Days)}
      </StatStrip>
    </div>
  );
}

export function AuthPosture({ data }: { data: Snapshot }) {
  const { notCheckedReason: reason } = data.adminAuth;
  return (
    <Card title="Admin auth posture" stamp={reason ? "not checked" : "lockout state"}>
      <div className="gt-a-tw">
        <table className="gt-a-tbl">
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {reason ? (
              <NotRead cols={2}>Not checked — {reason}</NotRead>
            ) : (
              <>
                <tr>
                  <th scope="row">Locked accounts now</th>
                  <td className="gt-a-m">{data.adminAuth.lockedAccountsNow.toLocaleString()}</td>
                </tr>
                <tr>
                  <th scope="row">Failed attempts / 24h</th>
                  <td className="gt-a-m">{data.adminAuth.failedAttemptsLast24Hours.toLocaleString()}</td>
                </tr>
              </>
            )}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

const TABLES = ["audit_log", "admin_auth_attempts", "customer_memory"] as const;

function SchemaRow({ name, data }: { name: (typeof TABLES)[number]; data: Snapshot }) {
  const reason = data.schemaNotChecked[name];
  const present = data.schemaPresent[name];
  const cell = reason ? (
    <StatusLabel kind="notrun">Not checked — {reason}</StatusLabel>
  ) : present ? (
    <StatusLabel kind="pass">Present</StatusLabel>
  ) : (
    <StatusLabel kind="notrun">Not yet initialised</StatusLabel>
  );
  return (
    <tr>
      <th scope="row" className="gt-a-m">
        {name}
      </th>
      <td>{cell}</td>
    </tr>
  );
}

export function SchemaPresence({ data }: { data: Snapshot }) {
  const reason = data.notCheckedReason;
  return (
    <Card title="Schema presence" stamp={reason ? "not checked" : "table probe"}>
      <div className="gt-a-tw">
        <table className="gt-a-tbl">
          <thead>
            <tr>
              <th scope="col">Table</th>
              <th scope="col">Present</th>
            </tr>
          </thead>
          <tbody>
            {reason ? <NotRead cols={2}>Not checked — {reason}</NotRead> : TABLES.map((t) => <SchemaRow key={t} name={t} data={data} />)}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

export function Retention({ data }: { data: Snapshot }) {
  const rows: Array<[string, string]> = [
    ["Audit log retention", `${data.retention.auditLogYears} years (SOC2 standard)`],
    ["Scan data retention", `${data.retention.scansDays} days (purge job runs nightly)`],
    ["Encryption at rest", data.encryption.atRest.replace(/_/g, " ")],
    ["Encryption in transit", data.encryption.inTransit.replace(/_/g, " ")],
  ];
  return (
    <Card title="Data retention and encryption" stamp="policy, as configured">
      <div className="gt-a-tw">
        <table className="gt-a-tbl">
          <thead>
            <tr>
              <th scope="col">Measure</th>
              <th scope="col">Value</th>
            </tr>
          </thead>
          <tbody>
            {rows.map(([k, v]) => (
              <tr key={k}>
                <th scope="row">{k}</th>
                <td className="gt-a-m">{v}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </Card>
  );
}

/** The hash chain, in one of its four states: intact, broken, not checked, nothing to verify. */
export function ChainCard({ data }: { data: Snapshot }) {
  const { chainOk, chainNotCheckedReason, chainBrokenAt } = data.audit;
  let line: ReactNode;
  if (chainOk === true) line = <StatusLabel kind="pass">Hash chain intact across the recent 200-row probe window</StatusLabel>;
  else if (chainOk === false) {
    line = <StatusLabel kind="blocker">Hash chain broken at id {chainBrokenAt}: tampering or migration error. Investigate.</StatusLabel>;
  } else if (chainNotCheckedReason) line = <StatusLabel kind="notrun">Hash chain: Not checked — {chainNotCheckedReason}</StatusLabel>;
  else line = <StatusLabel kind="notrun">Hash chain: nothing to verify yet (audit_log is empty)</StatusLabel>;
  const stamp = chainOk === true ? "intact" : chainOk === false ? "broken" : "not checked";
  return (
    <Card title="Audit log hash chain" stamp={stamp}>
      <div className="gt-a-b gt-cp-chain" data-state={chainOk === false ? "fail" : undefined}>
        {line}
      </div>
    </Card>
  );
}
