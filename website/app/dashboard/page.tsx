"use client";

import { useState, useEffect, useCallback } from "react";
import Link from "next/link";
import FindingsPanel from "@/app/components/FindingsPanel";
import AiHandoffExport from "@/app/components/AiHandoffExport";
import { customerScanSummary } from "@/app/lib/not-checked-copy";
import SiblingProducts from "@/app/components/SiblingProducts";
import NewScanLink from "@/app/components/NewScanLink";
import { TIERS } from "@/app/lib/checkout-tiers";
import { SupportConversation } from "@/app/components/support/SupportConversation";
import { useSupportMode } from "@/app/components/support/useSupportChat";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";
import { FigurePlate, PanelHead, PanelMessage, PanelShell, SkeletonRows, StateCard, type Figure } from "@/app/components/panel/PanelParts";

// CommonJS interop — clears the support conversation's browser copy on sign-out.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { clearSupportCopy } = require("@/app/lib/support/client") as {
  clearSupportCopy(win: Window, makeEvent: (type: string) => Event): void;
};

interface ModuleSummary {
  name: string;
  status: "passed" | "failed" | "skipped" | "pending" | "running";
  checks: number;
  issues: number;
  duration: number;
  details?: string[];
  skipped?: string;
}

interface ScanRecord {
  id: string;
  session_id: string;
  repo_url: string;
  tier: string;
  status: string;
  score: number | null;
  /** Set when this scan may not wear a score: it was cut short, partial or report-only (GT-F.84). */
  grade_withheld?: string | null;
  /** The words for it, from the engine's own labels (gate-verdict.js). */
  grade_withheld_text?: string | null;
  duration_ms: number | null;
  tier_price_usd: string | null;
  summary: string | null;
  created_at: string;
  completed_at: string | null;
  results: Record<string, unknown> | null;
}

interface CustomerInfo {
  login: string;
  email: string;
  /** From /api/auth/me: this session is let into /admin. */
  admin?: boolean;
}

interface DashboardData {
  scans: ScanRecord[];
  customer: CustomerInfo | null;
  note?: string;
}

/** The customer-facing name of a stored tier ("nuclear" is shown as Forensic). */
function tierLabel(tier: string): string {
  return TIERS[tier]?.name ?? (tier ? tier.charAt(0).toUpperCase() + tier.slice(1) : "Scan");
}

/** owner/repo for display, whichever git host the URL names. */
function repoLabel(url: string): string {
  return url.replace(/^https?:\/\/(www\.)?(github|merjax|gluecron)\.com\//i, "");
}

const STATUS_LABEL: Record<string, string> = { completed: "Completed", failed: "Failed", pending: "Pending", running: "Running", queued: "Queued" };
const statusLabel = (status: string): string => STATUS_LABEL[status] ?? (status ? status.charAt(0).toUpperCase() + status.slice(1) : "Unknown");

const ME_TIMEOUT_MS = 10_000;

type AuthState = "loading" | "signed_in" | "signed_out" | "unreachable";
type ScansState = "loading" | "ready" | "error" | "unverified";

export default function Dashboard() {
  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [auth, setAuth] = useState<AuthState>("loading");
  const [scansState, setScansState] = useState<ScansState>("loading");
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [data, setData] = useState<DashboardData | null>(null);
  const [expandedScan, setExpandedScan] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const supportMode = useSupportMode();

  // Check auth status on mount (and on retry). A hung request is aborted and
  // says so, with a retry, instead of an endless spinner.
  useEffect(() => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), ME_TIMEOUT_MS);
    fetch("/api/auth/me", { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : r.status === 401 ? null : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        if (d?.login) { setCustomer(d); setAuth("signed_in"); } else setAuth("signed_out");
      })
      .catch(() => setAuth("unreachable"))
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [attempt]);

  const loadScans = useCallback(async () => {
    if (!customer) return;
    try {
      const res = await fetch("/api/dashboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: customer.email }),
      });
      if (res.ok) {
        setData(await res.json());
        setScansState("ready");
      } else if (res.status === 401) {
        setCustomer(null);
        setData(null);
        setAuth("signed_out");
      } else if (res.status === 403) {
        // email_not_verified: the address is not verified, so it is not an
        // account with scans. Say that; never an empty "No scans yet".
        setData(null);
        setScansState("unverified");
      } else {
        setScansState("error");
      }
    } catch {
      // A failed read is an error with a retry, never "No scans yet".
      setScansState("error");
    }
  }, [customer]);

  useEffect(() => {
    if (customer) loadScans();
  }, [customer, loadScans]);

  async function logout() {
    // Clear the local support copy FIRST, before any request: a failed
    // sign-out must not leave it behind (the server keeps the conversation).
    clearSupportCopy(window, (type) => new Event(type));
    setLogoutError(null);
    try {
      const res = await fetch("/api/auth/logout", { method: "POST" });
      if (!res.ok) throw new Error(String(res.status));
    } catch {
      // Still signed in: say so rather than showing a signed-out page.
      setLogoutError("Sign out failed. You are still signed in; try again.");
      return;
    }
    setCustomer(null);
    setData(null);
    setAuth("signed_out");
  }

  if (auth === "loading") {
    return (
      <PanelShell width="narrow" inLayout>
        <SkeletonRows rows={1} label="Checking your sign-in" />
      </PanelShell>
    );
  }

  if (auth === "unreachable") {
    return (
      <PanelShell width="center" inLayout>
        <StateCard
          kind="notChecked"
          as="h1"
          centered
          title="Could not check your sign-in"
          actions={<button type="button" onClick={() => { setAuth("loading"); setAttempt((n) => n + 1); }} className="btn-primary rp-btn">Try again</button>}
        >
          <p>GateTest did not answer in time. Your scans are safe; try again.</p>
        </StateCard>
      </PanelShell>
    );
  }

  // Not logged in — the one sign-in page offers every provider
  if (!customer) {
    return (
      <PanelShell width="center" inLayout>
        <StateCard
          kind="signedOut"
          as="h1"
          centered
          title="Sign in to GateTest"
          actions={
            <>
              <Link href="/login?next=%2Fdashboard" className="btn-primary rp-btn">Sign in</Link>
              <Link href="/" className="btn-secondary rp-btn">Back to GateTest</Link>
            </>
          }
        >
          <p>View your scan history and detailed results.</p>
        </StateCard>
      </PanelShell>
    );
  }

  // Logged in — dashboard
  const scans = data?.scans || [];
  const totalSpent = scans.reduce((sum, s) => sum + Number(s.tier_price_usd || 0), 0);
  const completed = scans.filter((s) => s.status === "completed").length;
  const latest = scans[0];
  // "Total Spent" is a receipt, shown only when something was spent: a "$0"
  // figure on a free account reads as a price tag.
  const figures: Figure[] = [
    { label: "Scans", value: scans.length },
    { label: "Completed", value: completed },
    { label: "Latest score", value: latest?.score != null ? latest.score : null, note: latest?.score == null ? scoreNote(latest) : undefined },
    ...(totalSpent > 0 ? [{ label: "Total spent", value: `$${totalSpent.toFixed(0)}` }] : []),
  ];

  return (
    <PanelShell inLayout>
      <PanelHead
        title="Dashboard"
        sub={<>Signed in as <code>{customer.login}</code></>}
        actions={
          <>
            {customer.admin && <Link href="/admin" className="cp-link cp-link-quiet">Admin</Link>}
            <button type="button" onClick={logout} className="cp-link cp-link-quiet">Sign out</button>
            <NewScanLink className="btn-primary rp-btn">New scan</NewScanLink>
          </>
        }
      />
      {logoutError && <div className="mb-4"><PanelMessage tone="found" role="alert">{logoutError}</PanelMessage></div>}

      {scansState === "ready" && scans.length > 0 && <FigurePlate figures={figures} label="Your scans in numbers" />}

      {scansState === "loading" && <SkeletonRows rows={3} label="Loading your scans" />}

      {scansState === "error" && (
        <StateCard
          kind="error"
          title="Could not load your scans"
          actions={<button type="button" onClick={() => { setScansState("loading"); void loadScans(); }} className="btn-primary rp-btn">Try again</button>}
        >
          <p>Your scans are not lost; the list did not load. Try again.</p>
        </StateCard>
      )}

      {scansState === "unverified" && (
        <StateCard kind="unverified" title="Verify your e-mail to see your scans" markWord="Not checked">
          <p>
            The address on this sign-in has not been verified by the provider, so GateTest does not match it to any scan history. Sign in with a provider that verifies your e-mail.
          </p>
        </StateCard>
      )}

      {/* Empty state: only once the list has really loaded */}
      {scansState === "ready" && scans.length === 0 && (
        <div className="space-y-6">
          <StateCard
            kind="empty"
            title="No scans yet"
            actions={<NewScanLink className="btn-primary rp-btn">Scan your first repo</NewScanLink>}
          >
            <p>Scans you start from this site appear here.</p>
            <p className="cp-small">
              Scans the Merjax or GitHub integration runs on your pushes and pull requests are reported on the commit and the pull request themselves, not in this list.
            </p>
          </StateCard>
          <SiblingProducts />
        </div>
      )}

      {/* Scan list */}
      {scansState === "ready" && scans.length > 0 && (
        <section aria-labelledby="dashboard-scans-heading">
          <h2 id="dashboard-scans-heading" className="cp-h2">Your scans</h2>
          <div className="glass-card rp-card cp-card">
            <ul className="cp-rows">
              {scans.map((scan) => <ScanRow key={scan.id} scan={scan} expanded={expandedScan === scan.id} onToggle={() => setExpandedScan(expandedScan === scan.id ? null : scan.id)} />)}
            </ul>
          </div>
        </section>
      )}

      {/* The support agent, with this account's own scans and
          subscriptions as its account facts (lib/support/account.js) —
          when the agent is on. Off, it answers from the published
          information only, and the heading says what it can do. */}
      <section aria-labelledby="dashboard-support-heading" className="cp-section">
        <h2 id="dashboard-support-heading" className="cp-h2">{supportMode === "agent" ? "Questions about your account" : "Questions about GateTest"}</h2>
        <div className="glass-card rp-card cp-card">
          <SupportConversation variant="panel" />
        </div>
      </section>
    </PanelShell>
  );
}

/** The honest words for a missing score: why there is none, never a dash. */
function scoreNote(scan: ScanRecord | undefined): string | undefined {
  if (!scan) return undefined;
  if (scan.grade_withheld) return "Not graded";
  if (scan.status !== "completed") return "Scan not finished";
  return "No score recorded";
}

type RowState = { glyph: GlyphState; word: string };

/** One state per scan, from what the record carries: a finished scan with no readable results is "not read", never a pass. */
function rowState(scan: ScanRecord, issues: number | null): RowState {
  if (scan.status === "failed") return { glyph: "failed", word: "Failed" };
  if (scan.status === "running") return { glyph: "running", word: "Running" };
  if (scan.status === "pending" || scan.status === "queued") return { glyph: "queued", word: statusLabel(scan.status) };
  if (scan.status !== "completed") return { glyph: "notChecked", word: statusLabel(scan.status) };
  if (scan.grade_withheld) return { glyph: "notChecked", word: "Not graded" };
  if (issues === null) return { glyph: "notChecked", word: "Result not read" };
  if (issues > 0) return { glyph: "blocking", word: `${issues} issue${issues === 1 ? "" : "s"} found` };
  return { glyph: "pass", word: "Passed" };
}

function ScanRow({ scan, expanded, onToggle }: { scan: ScanRecord; expanded: boolean; onToggle: () => void }) {
  const raw = (scan.results as Record<string, unknown> | null)?.modules;
  const modules = Array.isArray(raw) ? (raw as Array<Record<string, unknown>>) : [];
  const issues = modules.length > 0 ? modules.reduce((n, m) => n + (Number(m.issues) || 0), 0) : null;
  const state = rowState(scan, issues);
  const panelId = `scan-detail-${scan.id}`;
  return (
    <li>
      <button type="button" onClick={onToggle} aria-expanded={expanded} aria-controls={panelId} className="cp-scan-btn">
        <span className="cp-repo">{repoLabel(scan.repo_url)}</span>
        <span className="inline-flex items-center gap-3"><StateGlyph state={state.glyph} label={state.word} /><span className="cp-chev" aria-hidden="true" /></span>
        <span className="cp-facts">
          <span>{tierLabel(scan.tier)}</span>
          {scan.score != null && <span>Score {scan.score}</span>}
          {scan.grade_withheld && <span>Not graded: {scan.grade_withheld_text}</span>}
          {scan.duration_ms ? <span>{(scan.duration_ms / 1000).toFixed(1)} s</span> : null}
          {scan.tier_price_usd && <span>${Number(scan.tier_price_usd).toFixed(0)}</span>}
          <span className="when">{scan.created_at ? new Date(scan.created_at).toLocaleDateString() : "Date not read"}</span>
        </span>
      </button>
      {expanded && (
        <div className="cp-detail" id={panelId}>
          {scan.summary && <p>{customerScanSummary(scan.summary)}</p>}
          {modules.length > 0 ? (
            <>
              <ul className="cp-mods" aria-label="Checks in this scan">
                {modules.map((mod) => {
                  const status = mod.status as string;
                  const count = (mod.issues as number) || 0;
                  const name = mod.name as string;
                  const glyph: GlyphState = status === "passed" ? "pass" : status === "failed" ? "blocking" : "notChecked";
                  return (
                    <li key={name}>
                      <span className="name">{name}</span>
                      <span className="inline-flex items-center gap-2">
                        {count > 0 && <span className="n">{count}</span>}
                        <StateGlyph state={glyph} label={status === "passed" ? "passed" : status === "failed" ? "found" : "not checked"} />
                      </span>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-6"><FindingsPanel modules={modules as unknown as ModuleSummary[]} repoUrl={scan.repo_url} /></div>
              <AiHandoffExport modules={modules as unknown as ModuleSummary[]} repoUrl={scan.repo_url} tier={scan.tier} className="mt-4" />
            </>
          ) : (
            <p>Not read: detailed module results are not available for this scan.</p>
          )}
          <div className="cp-detail-foot">
            <a
              href={`/scan/status?session_id=${scan.session_id}&repo_url=${encodeURIComponent(scan.repo_url)}&tier=${scan.tier}`}
              className="cp-link"
            >
              View full scan results
            </a>
          </div>
        </div>
      )}
    </li>
  );
}
