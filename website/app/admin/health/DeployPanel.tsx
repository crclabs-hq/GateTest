"use client";

/**
 * "Deployed build" on /admin/health (admin PR #6, proof 6): the readiness
 * line — "Deployed 7c41d0e = main · 0 behind" — and the facts behind it.
 *
 * Stale means deployed ≠ main, never age (lib/admin-build-status.ts). The
 * build's age is printed as a fact and judges nothing. A build that could
 * not be compared to main reads "◌ cannot tell" with the reason — never
 * "fresh". The read itself is a <Panel>: a failed read of the build status
 * is "▍ Failed", which is a different thing from a stale build.
 */

import { CannotTellState, CopyId, Panel, RelativeTime, StatusLabel, useAdminFetch } from "../_ui";
import { parseDeployView, staleWord, type DeployView } from "./deploy-view";

const ENDPOINT = "/api/admin/build-status";

function DeployFacts({ view }: { view: DeployView }) {
  const stale = staleWord(view);
  return (
    <>
      <p className="gt-readiness" data-mark={view.relation.mark}>
        <StatusLabel kind={view.relation.mark}>
          Deployed <span className="gt-mono">{view.deployedShortCommit}</span> {view.relation.text}
        </StatusLabel>
      </p>
      <dl className="gt-kv">
        <div className="gt-kv-row">
          <dt>Deployed</dt>
          <dd>
            <CopyId value={view.deployedCommit} noun="deployed commit" />
          </dd>
        </div>
        <div className="gt-kv-row">
          <dt>Main</dt>
          <dd>{view.main.commit ? <CopyId value={view.main.commit} noun="main commit" /> : <span>not read</span>}</dd>
        </div>
        <div className="gt-kv-row">
          <dt>Stale</dt>
          <dd>
            <StatusLabel kind={stale.mark}>{stale.text}</StatusLabel>
          </dd>
        </div>
        <div className="gt-kv-row">
          <dt>Built</dt>
          <dd>
            <RelativeTime value={view.builtAt} unknown="build time not stamped" />
          </dd>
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
