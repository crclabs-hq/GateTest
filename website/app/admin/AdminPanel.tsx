"use client";

import { useState, useEffect, useCallback } from "react";
import type { TabDef } from "./ui";
import { GlassTabs, GlassTabPanel } from "./overview/GlassTabs";
import "./overview/glass-parts.css";
import { OverviewDashboard } from "./OverviewDashboard";
import { LiveOps } from "./LiveOps";
import type { DbData } from "./tabs/types";
import { RepoScanTab } from "./tabs/RepoScanTab";
import { ServerScanTab } from "./tabs/ServerScanTab";
import { NuclearScanTab } from "./tabs/NuclearScanTab";
import { WatchdogTab } from "./tabs/WatchdogTab";
import { ScansTab } from "./tabs/ScansTab";
import { CustomersTab } from "./tabs/CustomersTab";
import { KeysTab } from "./tabs/KeysTab";
import { PlatformsTab } from "./tabs/PlatformsTab";
import { AccountsTab } from "./tabs/AccountsTab";

// The admin console shell — header, stats bar, tab navigation. Each tab's
// state and behaviour lives in its own component under ./tabs/ (split out of
// the former 2,556-line god component). This file owns only what every tab
// shares: the /api/admin/stats data (stats bar + Scans + Customers) and the
// active-tab switch.

// "overview" is first and the default: /admin opens on what is happening
// now (live operations + the overview cards), not on an empty scan form.
const ADMIN_TABS: TabDef[] = [
  { id: "overview", label: "Overview" },
  { id: "scan", label: "Repo Scan" },
  { id: "server", label: "Server Scan" },
  { id: "nuclear", label: "Forensic Scan", danger: true },
  { id: "watchdog", label: "Watchdog" },
  { id: "scans", label: "Recent Scans" },
  { id: "customers", label: "Customers" },
  { id: "keys", label: "API Keys" },
  { id: "platforms", label: "Platforms" },
  { id: "accounts", label: "GitHub Accounts" },
];

/**
 * Live problem signals painted onto the tab bar, so a broken section is
 * visible without clicking into it.
 *
 * Motivated by the 2026-07-27 audit: production was 102 commits stale with
 * RESEND_API_KEY unset (paid MCP keys silently never sending) and nothing in
 * this console said so. Every signal below is read from an endpoint that
 * already existed — the data was there, it just had nowhere to surface.
 */
interface TabSignals {
  /** siblings reporting down/unreachable → Platforms */
  siblingsDown: number;
  siblingNames: string[];
  /** scans in a failed state → Recent Scans */
  failedScans: number;
}
type AdminTabId = "overview" | "scan" | "server" | "nuclear" | "watchdog" | "scans" | "customers" | "keys" | "platforms" | "accounts";

/**
 * `/admin?tab=<id>` opens that tab, so every number on the Overview can link
 * to the list behind it today (05-synthesis.md §6 PR 3). PR 4 lifts the tabs
 * into routes and turns these into redirects. An unknown id opens Overview.
 */
export function tabFromQuery(tab: string | undefined): AdminTabId {
  return ADMIN_TABS.some((t) => t.id === tab) ? (tab as AdminTabId) : "overview";
}

interface AdminPanelProps {
  adminLogin: string;
  initialTab?: string;
}

export default function AdminPanel({ adminLogin, initialTab }: AdminPanelProps) {
  const [dbData, setDbData] = useState<DbData | null>(null);
  const [dbLoading, setDbLoading] = useState(true);
  const [dbError, setDbError] = useState("");
  const [activeTab, setActiveTab] = useState<AdminTabId>(() => tabFromQuery(initialTab));
  const [statsError, setStatsError] = useState("");
  const [signals, setSignals] = useState<TabSignals>({ siblingsDown: 0, siblingNames: [], failedScans: 0 });

  const loadDbData = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/stats");
      if (res.ok) {
        const data = await res.json();
        setDbData(data);
        setStatsError("");
      } else {
        // Was swallowed as "DB not available yet — that's fine", which made a
        // broken stats endpoint indistinguishable from an empty database.
        setStatsError(`Stats unavailable — HTTP ${res.status}`);
      }
    } catch (err) {
      setStatsError(err instanceof Error ? err.message : "Stats request failed");
    } finally {
      setDbLoading(false);
    }
  }, []);

  // Sibling health drives the Platforms badge. Best-effort: this panel must
  // still render if the aggregator is down, so a failure here is recorded as
  // "no signal" rather than surfaced as a false all-clear.
  const loadSignals = useCallback(async () => {
    try {
      const res = await fetch("/api/admin/platform-siblings", { cache: "no-store" });
      if (!res.ok) return;
      const data = (await res.json()) as {
        siblings?: Array<{ name: string; healthy: boolean; status?: string }>;
      };
      // "needs_key" means we are not allowed to look (no status key set), not
      // that the sibling is down — counting it painted a red badge over
      // healthy platforms. It is shown on the Platforms tab itself instead.
      const unhealthy = (data.siblings || []).filter((s) => !s.healthy && s.status !== "needs_key");
      setSignals((prev) => ({
        ...prev,
        siblingsDown: unhealthy.length,
        siblingNames: unhealthy.map((s) => s.name),
      }));
    } catch {
      /* error-ok — leave the previous signal rather than inventing a clean one */
    }
  }, []);

  useEffect(() => {
    loadDbData();
    loadSignals();
  }, [loadDbData, loadSignals]);

  useEffect(() => {
    const failed = Number(dbData?.stats?.failed_scans || 0);
    setSignals((prev) => (prev.failedScans === failed ? prev : { ...prev, failedScans: failed }));
  }, [dbData]);

  // Decorate the static tab list with whatever is currently wrong.
  const tabs: TabDef[] = ADMIN_TABS.map((t) => {
    if (t.id === "platforms" && signals.siblingsDown > 0) {
      return {
        ...t,
        status: "error",
        count: signals.siblingsDown,
        statusLabel: `${signals.siblingNames.join(", ")} not reporting healthy`,
      };
    }
    if (t.id === "scans" && signals.failedScans > 0) {
      return {
        ...t,
        status: "warn",
        count: signals.failedScans,
        statusLabel: `${signals.failedScans} scan(s) in a failed state`,
      };
    }
    return t;
  });

  async function initDb() {
    setDbError("");
    try {
      const res = await fetch("/api/db/init", { method: "POST" });
      const data = await res.json();
      if (data.ok) {
        loadDbData();
      } else {
        setDbError(data.error || "DB init failed");
      }
    } catch (err) {
      setDbError(err instanceof Error ? err.message : "DB init failed");
    }
  }

  // adminLogin is shown by the admin shell's sidebar (AdminShell.tsx) now —
  // this component used to render its own header with the same "Signed in
  // as" line plus links to four sections; both are redundant once every
  // page moved into the shell (issue #691), so the parameter stays (kept
  // for API stability / tests) but this component itself is chrome-free.
  void adminLogin;

  return (
    <div>
      <div className="relative max-w-6xl mx-auto px-6 py-6">
        {/* The stats bar that sat here is gone (05-synthesis.md §4, PR 3): it
            repeated the Overview's numbers from a second query, and its
            "Revenue" summed list prices over failed scans too. The Overview
            reads them once, as "Billed (scans)" over completed scans. The
            /api/admin/stats read below stays only for the Scans and
            Customers tabs and their signal, which leave with PR 4. */}

        {/* Tab navigation: a WAI-ARIA tablist (arrows, Home, End, aria-controls) as glass pills */}
        <GlassTabs tabs={tabs} active={activeTab} onChange={(id) => setActiveTab(id as AdminTabId)} />

        {/* A failing stats endpoint used to be indistinguishable from an
            empty database. Say which it is. */}
        {statsError && (
          <div className="gt-admin-card gt-admin-ops-banner" data-state="fail">
            <p>{statsError}</p>
          </div>
        )}

        {/* DB init notice */}
        {dbData?.note && (
          <div className="gt-admin-card gt-admin-ops-banner" data-state="warn">
            <p>{dbData.note}</p>
            <button onClick={initDb} className="btn-primary px-4 py-2 text-xs mt-2">
              Initialize Database
            </button>
            {dbError && <p className="text-danger text-sm mt-2">{dbError}</p>}
          </div>
        )}

        <GlassTabPanel id={activeTab}>
          {/* The Overview — verdict, Next actions, readiness, panels — then live operations. */}
          {activeTab === "overview" && (
            <>
              <OverviewDashboard />
              <LiveOps />
            </>
          )}
          {activeTab === "scan" && <RepoScanTab onScanRecorded={loadDbData} />}
          {activeTab === "server" && <ServerScanTab />}
          {activeTab === "nuclear" && <NuclearScanTab />}
          {activeTab === "watchdog" && <WatchdogTab />}
          {activeTab === "scans" && <ScansTab dbData={dbData} dbLoading={dbLoading} />}
          {activeTab === "customers" && <CustomersTab dbData={dbData} dbLoading={dbLoading} />}
          {activeTab === "keys" && <KeysTab />}
          {activeTab === "platforms" && <PlatformsTab />}
          {activeTab === "accounts" && <AccountsTab />}
        </GlassTabPanel>
      </div>
    </div>
  );
}
