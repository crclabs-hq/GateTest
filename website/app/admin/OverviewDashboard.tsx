"use client";

/**
 * The Overview (docs/admin-audit/05-synthesis.md §6 PR 3): the verdict, Next
 * actions, Readiness and the data panels, all from ONE read of
 * /api/admin/overview, so no two parts of the page can disagree.
 *
 * The read goes through useAdminFetch (three states, 10 s timeout, re-read
 * every 60 s only while the tab is visible, never overlapping). When the read
 * itself fails the headline is "Cannot confirm the gate" with the endpoint,
 * status and request id — nothing below it pretends to know more.
 */

import { verdictForCannotTell, verdictForFailedRead, verdictFromPanels } from "../lib/admin-verdict";
import { CannotTellState, FailedState, NextActions, ReadStamp, useAdminFetch, VerdictHeadline, type ReadView } from "./_ui";
import { IntegrationsPanel, ScansPanel, SecretsSummaryPanel } from "./overview/OverviewPanels";
import { overviewView } from "./overview/panel-view";
import { ReadinessPanel } from "./overview/ReadinessPanel";
import "./overview/overview.css";

export const OVERVIEW_ENDPOINT = "/api/admin/overview";
const REFRESH_MS = 60_000;

function Verdict({ page }: { page: ReturnType<typeof overviewView> }) {
  const cur = page.current;
  const stamp = <ReadStamp view={page as ReadView<unknown>} />;
  if (!cur) return <section className="gt-verdict" data-verdict="loading" aria-busy="true" aria-label="Gate verdict, loading" />;
  if (cur.state === "failed") {
    return (
      <>
        <VerdictHeadline verdict={verdictForFailedRead(cur.message)} stamp={stamp} />
        <FailedState
          what="could not read the Overview"
          read={cur}
          attempts={page.attempts}
          since={page.notOkSince}
          onRetry={page.retry}
        />
      </>
    );
  }
  if (cur.state === "cannot-tell") {
    return (
      <>
        <VerdictHeadline verdict={verdictForCannotTell(cur.reason)} stamp={stamp} />
        <CannotTellState reason={cur.reason} meta={cur.meta} />
      </>
    );
  }
  return <VerdictHeadline verdict={verdictFromPanels(cur.data.panels)} stamp={stamp} />;
}

export function OverviewDashboard() {
  const page = overviewView(useAdminFetch<unknown>(OVERVIEW_ENDPOINT, { intervalMs: REFRESH_MS }));
  const cur = page.current;
  return (
    <div className="gt-ov">
      <div className="gt-page-h">
        <h1>Overview</h1>
        <p>Every number links to the list behind it.</p>
      </div>
      <Verdict page={page} />
      {cur?.state === "ok" ? (
        <section className="gt-ov-actions" aria-labelledby="gt-ov-nx-h">
          <div className="gt-ov-sec-h">
            <h2 id="gt-ov-nx-h">Next actions</h2>
            <span className="gt-ov-hint">gate path first, then by mark · keys 1–8</span>
          </div>
          <NextActions actions={cur.data.actions} onRetry={page.retry} />
          <p className="gt-ov-def">Built from the same read as the panels on this page, so the list cannot disagree with them.</p>
        </section>
      ) : null}
      <ReadinessPanel page={page} />
      <div className="gt-ov-grid">
        <ScansPanel page={page} />
        <IntegrationsPanel page={page} />
        <SecretsSummaryPanel page={page} />
      </div>
    </div>
  );
}
