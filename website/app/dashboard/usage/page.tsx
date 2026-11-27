"use client";

/**
 * /dashboard/usage — the signed-in customer's usage meter.
 *
 * Same sign-in gate as /dashboard (GET /api/auth/me → GitHub OAuth), then
 * GET /api/dashboard/usage for the window the customer picks. Three honest
 * states after sign-in and never a fourth:
 *   - a report        → <UsageMeter> (which itself says "No usage recorded
 *                       yet" when the window is empty)
 *   - not checked     → the ledger answered 5xx or could not be reached;
 *                       says so, shows no numbers
 *   - not signed in   → the sign-in card
 * The CLI (`gatetest usage`) prints the same report from the same ledger.
 */

import { useEffect, useState } from "react";
import Link from "next/link";
import UsageMeter, { type UsageReport } from "@/app/components/UsageMeter";
import { PanelHead, PanelShell, SkeletonRows, StateCard } from "@/app/components/panel/PanelParts";

interface CustomerInfo {
  login: string;
  email: string;
}

type WindowDays = 7 | 30 | 90;
const WINDOWS: WindowDays[] = [7, 30, 90];

type LoadState =
  | { kind: "loading" }
  | { kind: "report"; report: UsageReport }
  | { kind: "unavailable"; status: number | null; message: string };

function fromParam(days: WindowDays): string {
  const now = new Date();
  const start = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - (days - 1) * 24 * 60 * 60 * 1000;
  return new Date(start).toISOString();
}

/**
 * One read of the meter. Resolves to the next page state, or "signed-out"
 * when the session has lapsed. Never throws — a network failure is the
 * "unavailable" state, with the reason, not a blank page.
 */
async function fetchUsage(days: WindowDays): Promise<LoadState | "signed-out" | "unverified"> {
  try {
    const res = await fetch(`/api/dashboard/usage?from=${encodeURIComponent(fromParam(days))}`, {
      headers: { Accept: "application/json" },
      cache: "no-store",
    });
    // A non-JSON body is a real failure mode (proxy error page, HTML 502): the state says the API answered
    // with a status; the parse error and the body's own text are not shown to the visitor.
    let body: { summary?: unknown; error?: unknown; code?: unknown } | null = null;
    try {
      body = await res.json();
    } catch { /* error-ok — a non-JSON body is reported by its HTTP status below */ }
    if (res.ok && body && body.summary) return { kind: "report", report: body as UsageReport };
    // 401 is a lapsed session. 403 email_not_verified is its own plain state: never a $0 meter.
    if (res.status === 401) return "signed-out";
    if (res.status === 403 && body?.code === "email_not_verified") return "unverified";
    return {
      kind: "unavailable",
      status: res.status,
      message: res.status === 503 ? "The usage ledger is not reachable right now." : `The usage API answered ${res.status}.`,
    };
  } catch (err) {
    return {
      kind: "unavailable",
      status: null,
      message: "The usage API could not be reached.",
    };
  }
}

export default function UsagePage() {
  const [customer, setCustomer] = useState<CustomerInfo | null>(null);
  const [authChecked, setAuthChecked] = useState(false);
  const [authFailed, setAuthFailed] = useState(false);
  const [unverified, setUnverified] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [days, setDays] = useState<WindowDays>(30);
  const [reload, setReload] = useState(0);
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  // A hung or failed sign-in check is aborted and said, with a retry.
  useEffect(() => {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 10_000);
    fetch("/api/auth/me", { signal: ctl.signal })
      .then((r) => (r.ok ? r.json() : r.status === 401 ? null : Promise.reject(new Error(String(r.status)))))
      .then((d) => {
        // A later answer clears an earlier failure: the first request of a re-run effect is aborted and lands in the catch below.
        setAuthFailed(false);
        if (d?.login) setCustomer(d);
        setAuthChecked(true);
      })
      .catch(() => { setAuthFailed(true); setAuthChecked(true); })
      .finally(() => clearTimeout(timer));
    return () => { clearTimeout(timer); ctl.abort(); };
  }, [attempt]);

  // The loading state is set by the handlers that change `days` / `reload`
  // (and is the initial state), so the effect only subscribes to the result.
  useEffect(() => {
    if (!customer) return undefined;
    let cancelled = false;
    fetchUsage(days).then((next) => {
      if (cancelled) return;
      if (next === "signed-out") setCustomer(null);
      else if (next === "unverified") setUnverified(true);
      else setState(next);
    });
    return () => {
      cancelled = true;
    };
  }, [customer, days, reload]);

  if (!authChecked) {
    return (
      <PanelShell width="narrow" inLayout>
        <SkeletonRows rows={1} label="Checking your sign-in" />
      </PanelShell>
    );
  }

  if (authFailed) {
    return (
      <PanelShell width="center" inLayout>
        <StateCard
          kind="notChecked"
          as="h1"
          centered
          title="Could not check your sign-in"
          actions={<button type="button" onClick={() => { setAuthFailed(false); setAuthChecked(false); setAttempt((n) => n + 1); }} className="btn-primary rp-btn">Try again</button>}
        >
          <p>GateTest did not answer in time. Try again.</p>
        </StateCard>
      </PanelShell>
    );
  }

  if (customer && unverified) {
    return (
      <PanelShell width="center" inLayout>
        <StateCard kind="unverified" as="h1" centered title="Verify your e-mail to see usage">
          <p>The address on this sign-in has not been verified by the provider, so GateTest does not match it to any usage. Sign in with a provider that verifies your e-mail.</p>
        </StateCard>
      </PanelShell>
    );
  }

  if (!customer) {
    return (
      <PanelShell width="center" inLayout>
        <StateCard
          kind="signedOut"
          as="h1"
          centered
          title="Sign in to see your usage"
          actions={
            <>
              <Link href="/login?next=%2Fdashboard%2Fusage" className="btn-primary rp-btn">Sign in</Link>
              <Link href="/dashboard" className="btn-secondary rp-btn">Back to the dashboard</Link>
            </>
          }
        >
          <p>Scans, fixes, AI tokens and estimated cost across every surface, with BYOK and metered runs listed separately.</p>
        </StateCard>
      </PanelShell>
    );
  }

  return (
    <PanelShell inLayout>
      <PanelHead
        title="Usage"
        sub={<>Signed in as <code>{customer.login}</code> · every surface, one meter</>}
        actions={
          <div className="cp-seg" role="group" aria-label="Window">
            {WINDOWS.map((w) => (
              <button
                key={w}
                type="button"
                onClick={() => {
                  if (w === days) return;
                  setState({ kind: "loading" });
                  setDays(w);
                }}
                aria-pressed={days === w}
              >
                {w}d
              </button>
            ))}
          </div>
        }
      />

      {state.kind === "loading" && <SkeletonRows rows={3} label="Reading your usage" />}

      {state.kind === "unavailable" && (
        <StateCard
          kind="notChecked"
          markWord="Not checked"
          title="Your usage could not be read"
          actions={
            <button
              type="button"
              onClick={() => {
                setState({ kind: "loading" });
                setReload((n) => n + 1);
              }}
              className="btn-primary rp-btn"
            >
              Try again
            </button>
          }
        >
          <p>
            {state.message}
            {state.status != null ? ` (HTTP ${state.status})` : ""} No numbers are shown because none were verified.
          </p>
        </StateCard>
      )}

      {state.kind === "report" && <UsageMeter report={state.report} />}

      <p className="cp-foot">
        The same report on the command line: <code className="cp-mono">gatetest usage</code> (reads your{" "}
        <code className="cp-mono">GATETEST_API_KEY</code>; add <code className="cp-mono">--json</code> for the raw report).
      </p>
    </PanelShell>
  );
}
