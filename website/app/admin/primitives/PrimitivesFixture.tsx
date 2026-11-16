"use client";

/**
 * The fixtures on /admin/primitives. Every fixture is built with the SAME
 * functions a real panel uses (classifyRead, failedTransport), so this page
 * cannot drift from what production panels render.
 */

import Link from "next/link";
import type { AdminRead } from "../../lib/admin-fetch";
import { classifyRead, failedTransport } from "../../lib/admin-fetch";
import {
  CopyId,
  MARK_KINDS,
  Panel,
  RelativeTime,
  Stat,
  StatStrip,
  StatusLabel,
  useAdminFetch,
  useNow,
  type ReadView,
} from "../_ui";

/** The endpoint the live panel reads. The journey intercepts exactly this path. */
export const LIVE_ENDPOINT = "/api/admin/build-status";

interface Row {
  name: string;
  count: number;
}

interface BuildStatus {
  deployedShortCommit?: string;
  buildAgeSeconds?: number | null;
  main?: { status?: string; behindBy?: number | null; checked?: boolean };
}

const SHA = "4f1e9c2e0b7a1d9c5e61a0b3c4d5e6f708192a3b";

function fixtureView<T>(read: AdminRead<T>, lastOk?: AdminRead<T>): ReadView<T> {
  return {
    current: read,
    lastOk: lastOk && lastOk.state === "ok" ? lastOk : null,
    loadingSince: null,
    attempts: read.state === "ok" ? 0 : 3,
    notOkSince: read.state === "ok" ? null : read.meta.at - 120_000,
  };
}

function Rows({ rows }: { rows: Row[] }) {
  return (
    <dl className="gt-kv">
      {rows.map((r) => (
        <div key={r.name} className="gt-kv-row">
          <dt>{r.name}</dt>
          <dd className="gt-mono">{r.count}</dd>
        </div>
      ))}
    </dl>
  );
}

function FixturePanels({ now }: { now: number }) {
  const at = now - 12_000;
  const ep = "/api/admin/example";
  const ok = classifyRead<Row[]>({ status: 200, body: [{ name: "Scans today", count: 17 }, { name: "Blocked", count: 3 }] }, { endpoint: ep, at });
  const empty = classifyRead<Row[]>({ status: 200, body: [] }, { endpoint: `${ep}?status=failed`, at });
  const failed = classifyRead<Row[]>({ status: 500, body: { error: "relation \"scans\" does not exist" }, requestIdHeader: "req_8f2a91c1" }, { endpoint: ep, at });
  const cannot = classifyRead<Row[]>({ status: 503, body: { ok: false, error: "database not configured" } }, { endpoint: ep, at });
  const timeout = failedTransport<Row[]>("timeout", { endpoint: ep, at, timeoutMs: 10_000 });
  const stale = classifyRead<Row[]>({ status: 502, body: { error: "upstream unavailable" } }, { endpoint: ep, at });
  const earlier = classifyRead<Row[]>({ status: 200, body: [{ name: "Scans today", count: 14 }] }, { endpoint: ep, at: now - 240_000 });
  const render = (rows: Row[]) => <Rows rows={rows} />;
  return (
    <div className="gt-grid" data-fixture="read-states">
      <Panel title="Ok" view={fixtureView(ok)} definition="Ok panels print when they were read, never the word OK.">{render}</Panel>
      <Panel title="Ok, empty" view={fixtureView(empty)} isEmpty={(r) => r.length === 0} emptyFill="A failed scan would be listed here with the step it died on.">
        {render}
      </Panel>
      <Panel title="Failed" view={fixtureView(failed)} what="the scans table">{render}</Panel>
      <Panel title="Cannot tell" view={fixtureView(cannot)} cannotTell={{ explain: "Either this deployment has no database, or its address is missing — this panel cannot decide.", action: <Link className="gt-admin-btn" href="/admin/secrets">Open secrets</Link> }}>
        {render}
      </Panel>
      <Panel title="Failed: timeout" view={fixtureView(timeout)} what="the scans table">{render}</Panel>
      <Panel title="Failed, last known kept" view={fixtureView(stale, earlier)} what="the scans table">{render}</Panel>
    </div>
  );
}

function LivePanel({ timeoutMs }: { timeoutMs: number }) {
  const view = useAdminFetch<BuildStatus>(LIVE_ENDPOINT, { timeoutMs });
  return (
    <Panel title="Live read" view={view} what="the build status" definition={`Reads ${LIVE_ENDPOINT} through adminFetch; times out at ${timeoutMs / 1000} s.`}>
      {(d) => (
        <dl className="gt-kv" data-live="ok">
          <div className="gt-kv-row">
            <dt>Deployed</dt>
            <dd>{d.deployedShortCommit ? <CopyId value={d.deployedShortCommit} noun="deployed commit" /> : "unknown"}</dd>
          </div>
          <div className="gt-kv-row">
            <dt>vs main</dt>
            <dd>{d.main?.checked ? d.main.status : "cannot tell"}</dd>
          </div>
        </dl>
      )}
    </Panel>
  );
}

export function PrimitivesFixture({ timeoutMs }: { timeoutMs: number }) {
  const now = useNow();
  return (
    <div className="gt-prims">
      <div className="gt-page-h">
        <h1>Primitives</h1>
        <p>Reference fixtures for the console&apos;s shared components. No number on this page is real except the live read.</p>
      </div>

      <section aria-labelledby="prims-marks">
        <h2 id="prims-marks">Marks</h2>
        <ul className="gt-mark-list">
          {MARK_KINDS.map((k) => (
            <li key={k} data-kind={k}>
              <StatusLabel kind={k} />
            </li>
          ))}
        </ul>
      </section>

      <section aria-labelledby="prims-live">
        <h2 id="prims-live">Live read</h2>
        <LivePanel timeoutMs={timeoutMs} />
      </section>

      <section aria-labelledby="prims-states">
        <h2 id="prims-states">Read states</h2>
        {now === null ? <p className="gt-loading">Preparing fixtures</p> : <FixturePanels now={now} />}
      </section>

      <section aria-labelledby="prims-stats">
        <h2 id="prims-stats">Stats</h2>
        <StatStrip label="Example stats">
          <Stat label="Scans · 7 d" value="84" detail="read 12s ago" />
          <Stat label="Billing" state="failed" detail="payments API 502" />
          <Stat label="Queue wait" state="cannot-tell" detail="no worker heartbeat" />
          <Stat label="Deployed" value={SHA.slice(0, 7)} mono />
        </StatStrip>
      </section>

      <section aria-labelledby="prims-ids">
        <h2 id="prims-ids">Ids and time</h2>
        <p className="gt-row">
          <CopyId value={SHA} noun="commit SHA" />
          <span>
            Created <RelativeTime value={now === null ? null : now - 3 * 3600_000} unknown="at an unknown time" />
          </span>
          <span>
            Last seen <RelativeTime value={null} unknown="never recorded" />
          </span>
        </p>
      </section>
    </div>
  );
}
