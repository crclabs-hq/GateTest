"use client";

/**
 * The Overview's data panels: Scans, Integrations, Secrets. Each renders
 * through the shared <Panel> (three read states) from its own slice of the
 * one /api/admin/overview read (./panel-view.ts). Every number links to the
 * list behind it.
 *
 * Defects these replace (01-measure.md, Overview): missing tables read as a
 * row of real-looking zeros; "Revenue" was SUM(tier_price_usd) over every
 * scan, failed ones included; cards linked nowhere; a ledger that threw read
 * as "no events".
 */

import type { ReactNode } from "react";
import { PANEL_HREFS, checkedRead, secretHref, type OverviewFacts, type PanelKey, type PanelRead } from "../../lib/admin-overview-model";
import { Panel, RelativeTime, StatusLabel, type ReadView } from "../_ui";
import { cannotTellOf, panelView, readPartOf, type PanelValue } from "./panel-view";

const usd = (n: number) => `$${n.toLocaleString("en-US", { maximumFractionDigits: 0 })}`;

function Row({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="gt-kv-row">
      <dt>{label}</dt>
      <dd>{children}</dd>
    </div>
  );
}

/**
 * <Panel> over one panel of the page read — its effective state (nested reads
 * included), the slice's own "decide" copy when it cannot tell, and the parts
 * that did read when it is not ok as a whole.
 */
function OverviewPanel<K extends PanelKey>({
  page,
  panel,
  title,
  what,
  definition,
  children,
}: {
  page: ReadView<OverviewFacts>;
  panel: K;
  title: string;
  what: string;
  definition: ReactNode;
  children: (data: PanelValue<K>) => ReactNode;
}) {
  const unknown = cannotTellOf(page, panel);
  const part = readPartOf(page, panel);
  return (
    <Panel
      title={title}
      view={panelView(page, panel)}
      what={what}
      definition={definition}
      partial={part === null ? undefined : children(part)}
      cannotTell={
        unknown
          ? {
              explain: unknown.decide,
              action: unknown.action ? (
                <a className="gt-admin-btn" href={unknown.action.href}>
                  {unknown.action.verb}
                </a>
              ) : undefined,
            }
          : undefined
      }
    >
      {children}
    </Panel>
  );
}

export function ScansPanel({ page }: { page: ReadView<OverviewFacts> }) {
  return (
    <OverviewPanel
      page={page}
      panel="scans"
      title="Scans"
      what="could not read the scans table"
      definition="Billed (scans) = list price of completed scans. It is not money received; payments live in the payments provider."
    >
      {(s) => (
        <>
          <div className="gt-ov-figures">
            <a className="gt-ov-fig" href={PANEL_HREFS.scans}>
              <span className="gt-ov-big">{s.today}</span>
              <span className="gt-ov-cap">today</span>
            </a>
            <a className="gt-ov-fig" href={PANEL_HREFS.scans}>
              <span className="gt-ov-mid">{s.thisWeek}</span>
              <span className="gt-ov-cap">this week</span>
            </a>
          </div>
          <dl className="gt-kv">
            <Row label="All time">
              <a href={PANEL_HREFS.scans}>{s.totalScans} scans</a> · {s.completedScans} completed
            </Row>
            <Row label="Billed (scans)">
              <a href={PANEL_HREFS.scans}>{usd(s.billedUsd)}</a> over {s.completedScans} completed
            </Row>
            <Row label="Avg score">{s.avgScore === null ? "no completed scan carries a score" : `${s.avgScore} / 100`}</Row>
            <Row label="Customers">
              <a href="/admin?tab=customers">{s.totalCustomers}</a>
            </Row>
          </dl>
        </>
      )}
    </OverviewPanel>
  );
}

function SubRead<T>({ read: raw, children }: { read: PanelRead<T>; children: (v: T) => ReactNode }) {
  const read = checkedRead(raw); // a missing or malformed nested read renders as failed, never throws or reads as ok
  if (read.state === "ok") return <>{children(read.value)}</>;
  if (read.state === "failed") return <StatusLabel kind="failed">Read failed — {read.reason}</StatusLabel>;
  return <StatusLabel kind="notrun">Cannot tell — {read.reason}</StatusLabel>;
}

export function IntegrationsPanel({ page }: { page: ReadView<OverviewFacts> }) {
  return (
    <OverviewPanel
      page={page}
      panel="integrations"
      title="Integrations"
      what="could not read the integrations"
      definition="An integration is not live until its first event arrives. Silence past 30 days is cannot tell, never healthy."
    >
      {(i) => (
        <dl className="gt-kv">
          <Row label="GitHub App">{i.gitHubAppConfigured ? "configured" : "not configured"}</Row>
          <Row label="Gluecron">{i.gluecronConfigured ? "configured" : "not configured"}</Row>
          <Row label="Marketplace">
            <SubRead read={i.marketplace}>
              {(m) => (
                <>
                  {m.activeInstalls} active installs · last event <RelativeTime value={m.lastEventAt} />
                </>
              )}
            </SubRead>
          </Row>
          <Row label="Tallrig events">
            <SubRead read={i.tallrig}>
              {(t) => (
                <>
                  {t.lastEventType ?? "untyped event"} · <RelativeTime value={t.lastEventAt} />{" "}
                  <a href="/admin/integrations/tallrig">open</a>
                </>
              )}
            </SubRead>
          </Row>
        </dl>
      )}
    </OverviewPanel>
  );
}

export function SecretsSummaryPanel({ page }: { page: ReadView<OverviewFacts> }) {
  return (
    <OverviewPanel
      page={page}
      panel="secrets"
      title="Secrets"
      what="could not read the environment catalogue"
      definition="Set = present and not placeholder text. Names only — no value ever leaves the server."
    >
      {(s) => (
        <>
          <dl className="gt-kv">
            <Row label="Required">
              {s.required.set} / {s.required.total} set
            </Row>
            <Row label="Important">
              {s.important.set} / {s.important.total} set
            </Row>
          </dl>
          {s.problems.length > 0 ? (
            <ul className="gt-ov-list">
              {s.problems.map((p) => (
                <li key={p.id}>
                  <StatusLabel kind={p.tier === "required" ? "blocker" : "high"}>
                    <a className="gt-id" href={secretHref(p.id)}>
                      {p.id}
                    </a>{" "}
                    {p.problem === "missing" ? "missing" : "placeholder"}
                  </StatusLabel>
                </li>
              ))}
            </ul>
          ) : null}
          <p className="gt-ov-open">
            <a href={PANEL_HREFS.secrets}>Open secrets</a>
          </p>
        </>
      )}
    </OverviewPanel>
  );
}
