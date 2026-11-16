"use client";

import { useState, useEffect, useCallback, type ReactNode } from "react";
import Link from "next/link";
import FindingsPanel from "@/app/components/FindingsPanel";
import SiblingProducts from "@/app/components/SiblingProducts";
import { useSalesGate } from "@/app/components/useSalesStatus";
import { SupportConversation } from "@/app/components/support/SupportConversation";
import { useSupportMode } from "@/app/components/support/useSupportChat";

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

/**
 * The dashboard's "new scan" call to action. While sales are open it goes to
 * the price table, as before; paused, loading or unreadable, it goes to the
 * free scan instead, so the dashboard never points a customer at a plan that
 * is not on sale (docs/onboarding-audit/05-synthesis.md, PR 5).
 */
function NewScanLink({ className, children }: { className: string; children: ReactNode }) {
  const gate = useSalesGate();
  const href = gate.state === "open" ? "/#pricing" : "/playground";
  return <Link href={href} className={className}>{children}</Link>;
}

export default function Dashboard() {
  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [loading, setLoading] = useState(true);
  const [logoutError, setLogoutError] = useState<string | null>(null);
  const [data, setData] = useState<DashboardData | null>(null);
  const [expandedScan, setExpandedScan] = useState<string | null>(null);
  const supportMode = useSupportMode();

  // Check auth status on mount
  useEffect(() => {
    fetch("/api/auth/me")
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => {
        if (d?.login) {
          setCustomer(d);
        }
        setLoading(false);
      })
      .catch(() => setLoading(false));
  }, []);

  const loadScans = useCallback(async () => {
    if (!customer) return;
    try {
      const res = await fetch("/api/dashboard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: customer.email }),
      });
      if (res.ok) {
        const json = await res.json();
        setData(json);
      } else if (res.status === 403) {
        // email_not_verified: this session's address is not verified, so it is not
        // an account with scans. Show the sign-in card (existing copy), never an
        // empty "No scans yet".
        setCustomer(null);
        setData(null);
      }
    } catch {
      // error-ok — a failed refresh keeps the previous data on screen; this page has no error surface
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
  }

  if (loading) {
    return (
      <div className="flex-1 flex items-center justify-center bg-background py-24">
        <div className="w-8 h-8 border-2 border-accent border-t-transparent rounded-full animate-spin" />
      </div>
    );
  }

  // Not logged in — show sign-in
  if (!customer) {
    return (
      <div className="flex-1 flex items-center justify-center bg-background px-6 py-16 sm:py-24">
        <div className="max-w-sm w-full text-center">
          <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-2">Sign in to GateTest</h1>
          <p className="text-muted text-sm mb-8">
            View your scan history, detailed results, and manage your repos.
          </p>
          {/* eslint-disable-next-line @next/next/no-html-link-for-pages -- an API route that redirects to GitHub: a full navigation, never a client-side page change */}
          <a
            href="/api/auth/github"
            className="btn-cta w-full py-3.5 text-sm block text-center rounded-xl font-semibold"
          >
            Sign in with GitHub
          </a>
          <div className="mt-6">
            <Link href="/" className="text-sm text-muted hover:text-foreground">
              &larr; Back to GateTest
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Logged in — dashboard
  const scans = data?.scans || [];
  const totalSpent = scans.reduce((sum, s) => sum + Number(s.tier_price_usd || 0), 0);

  return (
    <div className="flex-1 bg-background px-6 py-12 sm:py-16">
      <div className="max-w-4xl mx-auto">
        {/* Page header (the site header is rendered by the layout) */}
        <div className="flex flex-wrap items-center justify-between gap-4 mb-8">
          <div>
            <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground">Dashboard</h1>
            <p className="text-sm text-muted">
              Signed in as <span className="font-mono font-medium">{customer.login}</span>
            </p>
          </div>
          <div className="flex items-center gap-4">
            {customer.admin && (
              <Link href="/admin" className="text-sm text-muted hover:text-foreground">
                Admin
              </Link>
            )}
            <Link href="/dashboard/usage" className="text-sm text-muted hover:text-foreground">
              Usage
            </Link>
            <NewScanLink className="btn-primary px-5 py-2.5 text-sm">New Scan</NewScanLink>
            <button
              onClick={logout}
              className="text-sm text-muted hover:text-foreground"
            >
              Sign out
            </button>
          </div>
        </div>
        {logoutError && (
          <p role="alert" className="card p-4 mb-4 border-l-4 border-l-border text-sm text-foreground font-medium">
            {logoutError}
          </p>
        )}

        {/* Stats. "Total Spent" is a receipt, shown only when something was
            spent: a "$0" tile on a free account reads as a price tag. */}
        {scans.length > 0 && (
          <div className={`grid grid-cols-2 ${totalSpent > 0 ? "sm:grid-cols-4" : "sm:grid-cols-3"} gap-4 mb-8`}>
            <div className="card p-4 text-center">
              <p className="text-2xl font-bold">{scans.length}</p>
              <p className="text-xs text-muted">Total Scans</p>
            </div>
            <div className="card p-4 text-center">
              <p className="text-2xl font-bold">
                {scans.filter((s) => s.status === "completed").length}
              </p>
              <p className="text-xs text-muted">Completed</p>
            </div>
            <div className="card p-4 text-center">
              <p className="text-2xl font-bold">
                {scans[0]?.score != null ? scans[0].score : "—"}
              </p>
              <p className="text-xs text-muted">Latest Score</p>
            </div>
            {totalSpent > 0 && (
              <div className="card p-4 text-center">
                <p className="text-2xl font-bold">${totalSpent.toFixed(0)}</p>
                <p className="text-xs text-muted">Total Spent</p>
              </div>
            )}
          </div>
        )}

        {/* Empty state */}
        {scans.length === 0 && (
          <div className="space-y-6">
            <div className="card p-12 text-center">
              <p className="text-lg font-bold mb-2">No scans yet</p>
              <p className="text-muted text-sm mb-6">
                Run your first scan to see results here.
              </p>
              <NewScanLink className="btn-primary px-6 py-3 text-sm inline-block">
                Scan Your First Repo
              </NewScanLink>
            </div>
            <SiblingProducts />
          </div>
        )}

        {/* Scan list */}
        {scans.length > 0 && (
          <div className="space-y-3">
            <h2 className="text-lg font-bold">Your Scans</h2>
            {scans.map((scan) => {
              const isExpanded = expandedScan === scan.id;
              const modules = Array.isArray(
                (scan.results as Record<string, unknown>)?.modules
              )
                ? ((scan.results as Record<string, unknown>).modules as Array<Record<string, unknown>>)
                : [];

              return (
                <div key={scan.id} className="card overflow-hidden">
                  {/* Scan header — clickable */}
                  <button
                    onClick={() =>
                      setExpandedScan(isExpanded ? null : scan.id)
                    }
                    className="w-full p-5 text-left hover:bg-[var(--background-alt)] transition-colors cursor-pointer"
                  >
                    <div className="flex items-center justify-between mb-2">
                      <span className="font-mono text-sm font-medium truncate max-w-3/5">
                        {scan.repo_url.replace("https://github.com/", "")}
                      </span>
                      <span
                        className={`text-xs font-bold px-2.5 py-1 rounded-full ${
                          scan.status === "completed"
                            ? "bg-green-50 text-success"
                            : scan.status === "failed"
                              ? "bg-red-50 text-danger"
                              : "bg-yellow-50 text-warning"
                        }`}
                      >
                        {scan.status}
                      </span>
                    </div>
                    <div className="flex items-center gap-4 text-xs text-muted">
                      <span>{scan.tier} scan</span>
                      {scan.score != null && <span>Score: {scan.score}</span>}
                      {scan.grade_withheld && <span>Not graded: {scan.grade_withheld_text}</span>}
                      {scan.duration_ms && (
                        <span>{(scan.duration_ms / 1000).toFixed(1)}s</span>
                      )}
                      {scan.tier_price_usd && (
                        <span>${Number(scan.tier_price_usd).toFixed(0)}</span>
                      )}
                      <span className="ml-auto">
                        {scan.created_at
                          ? new Date(scan.created_at).toLocaleDateString()
                          : ""}
                      </span>
                      <span className="text-accent">
                        {isExpanded ? "▲" : "▼"}
                      </span>
                    </div>
                  </button>

                  {/* Expanded: module results */}
                  {isExpanded && (
                    <div className="border-t border-border px-5 py-4 bg-[var(--background-alt)]">
                      {scan.summary && (
                        <p className="text-sm text-muted mb-4">
                          {scan.summary}
                        </p>
                      )}

                      {modules.length > 0 ? (
                        <div className="space-y-4">
                          {/* Module summary grid */}
                          <div className="grid grid-cols-2 sm:grid-cols-3 gap-2">
                            {modules.map((mod) => {
                              const status = mod.status as string;
                              const issues = (mod.issues as number) || 0;
                              const name = mod.name as string;
                              return (
                                <div
                                  key={name}
                                  className={`flex items-center gap-2 p-2.5 rounded-lg border text-xs ${
                                    status === "passed"
                                      ? "border-green-100 bg-[var(--surface-solid)]"
                                      : status === "failed"
                                        ? "border-red-200 bg-red-50/40"
                                        : "border-border bg-[var(--surface-solid)]"
                                  }`}
                                >
                                  <span
                                    className={`w-5 h-5 rounded-md flex items-center justify-center font-bold text-2xs ${
                                      status === "passed"
                                        ? "bg-green-100 text-green-700"
                                        : status === "failed"
                                          ? "bg-red-100 text-red-700"
                                          : "bg-slate-100 text-slate-500"
                                    }`}
                                  >
                                    {status === "passed"
                                      ? "✓"
                                      : status === "failed"
                                        ? "!"
                                        : "–"}
                                  </span>
                                  <span className="font-medium text-foreground truncate flex-1">
                                    {name}
                                  </span>
                                  {issues > 0 && (
                                    <span className="text-red-600 font-semibold">
                                      {issues}
                                    </span>
                                  )}
                                </div>
                              );
                            })}
                          </div>

                          {/* Beautiful findings panel */}
                          <FindingsPanel
                            modules={modules as unknown as ModuleSummary[]}
                            repoUrl={scan.repo_url}
                          />
                        </div>
                      ) : (
                        <p className="text-sm text-muted">
                          Detailed module results not available for this scan.
                        </p>
                      )}

                      {/* Link to full results */}
                      <div className="mt-4 pt-3 border-t border-border">
                        <a
                          href={`/scan/status?session_id=${scan.session_id}&repo_url=${encodeURIComponent(scan.repo_url)}&tier=${scan.tier}`}
                          className="text-sm text-accent hover:underline"
                        >
                          View full scan results →
                        </a>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}

        {/* The support agent, with this account's own scans and
            subscriptions as its account facts (lib/support/account.js) —
            when the agent is on. Off, it answers from the published
            information only, and the heading says what it can do. */}
        <section aria-labelledby="dashboard-support-heading" className="mt-10 space-y-3">
          <h2 id="dashboard-support-heading" className="text-lg font-bold">{supportMode === "agent" ? "Questions about your account" : "Questions about GateTest"}</h2>
          <div className="card p-0 overflow-hidden">
            <SupportConversation variant="panel" />
          </div>
        </section>
      </div>
    </div>
  );
}
