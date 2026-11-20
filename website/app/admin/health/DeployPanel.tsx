"use client";

/**
 * "Deployed build" on /admin/health (admin PR #6, proof 6): the readiness
 * line — "Deployed 7c41d0e = main · 0 behind" — and the facts behind it, as
 * one figure row on one glass plate (DESIGN.md section 4 "Figures").
 *
 * Stale means deployed ≠ main, never age (lib/admin-build-status.ts). The
 * build's age is printed as a fact and judges nothing. A build that could
 * not be compared to main reads "cannot tell" with the reason — never
 * "fresh". The read itself is a <Panel>: a failed read of the build status
 * is "Failed", which is a different thing from a stale build.
 */

import { CannotTellState, CopyId, Mark, Panel, RelativeTime, Stat, StatStrip, StatusLabel, useAdminFetch } from "../_ui";
import { parseDeployView, staleWord, type DeployView } from "./deploy-view";

const ENDPOINT = "/api/admin/build-status";

/** "Stale" as one figure: Yes / No, or cannot tell with the reason. The words are staleWord's, never retyped here. */
function StaleStat({ view }: { view: DeployView }) {
  const stale = staleWord(view);
  const label = (
    <>
      <Mark kind={stale.mark} /> Stale
    </>
  );
  if (view.buildStale === null) return <Stat state="cannot-tell" label={label} detail={stale.text} />;
  return <Stat label={label} value={view.buildStale ? <span data-finding="">Yes</span> : "No"} detail={stale.text} />;
}

function MainStat({ view }: { view: DeployView }) {
  if (!view.main.commit) return <Stat state="cannot-tell" label="Main" detail={view.main.reason ?? "main was not read"} />;
  return <Stat mono label="Main" value={view.main.commit.slice(0, view.deployedShortCommit.length)} detail="read from the git host" />;
}

function DeployFacts({ view }: { view: DeployView }) {
  return (
    <>
      <p className="gt-readiness" data-mark={view.relation.mark}>
        <StatusLabel kind={view.relation.mark}>
          Deployed <span className="gt-mono">{view.deployedShortCommit}</span> {view.relation.text}
        </StatusLabel>
      </p>
      <div className="gt-a-plate gt-hl-plate">
        <StatStrip label="The deployed build against main">
          <Stat mono label="Deployed" value={view.deployedShortCommit} detail="the commit this build was made from" />
          <MainStat view={view} />
          <StaleStat view={view} />
          <Stat
            label="Built"
            value={<RelativeTime value={view.builtAt} unknown="Not stamped" />}
            detail={view.builtAt ? "from the build stamp; age judges nothing" : "this build carries no build time"}
          />
        </StatStrip>
      </div>
      <dl className="gt-kv gt-hl-ids">
        <div className="gt-kv-row">
          <dt>Deployed commit</dt>
          <dd>
            <CopyId value={view.deployedCommit} noun="deployed commit" />
          </dd>
        </div>
        <div className="gt-kv-row">
          <dt>Main commit</dt>
          <dd>{view.main.commit ? <CopyId value={view.main.commit} noun="main commit" /> : <span>not read</span>}</dd>
        </div>
      </dl>
    </>
  );
}

export function DeployPanel() {
  const read = useAdminFetch<unknown>(ENDPOINT);
  return (
    <Panel
      title="Deployed build"
      view={read}
      what="the build status"
      consequence="Whether the deployed build matches main is unknown because nothing was read."
      definition="Stale means deployed ≠ main, never age. Main is read through the git host's compare API; the build time comes from the build stamp."
    >
      {(data) => {
        const view = parseDeployView(data);
        return view ? (
          <DeployFacts view={view} />
        ) : (
          <CannotTellState
            reason="the build status answer has no readiness relation"
            explain="The server answered, but not in the shape this page reads — either it runs an older build or the route changed. This panel cannot decide."
          />
        );
      }}
    </Panel>
  );
}
