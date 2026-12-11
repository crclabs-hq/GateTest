"use client";

import React, { useState, FormEvent, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PreviewResults } from "./PreviewResults";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";
import { requestErrorMessage, timeoutSignal, TIMEOUT_MS } from "../status/fetch-timeout";
import { customerApiError } from "@/app/lib/api-error";

interface PreviewResult {
  ok: boolean;
  repo?: string;
  durationMs?: number;
  findings?: { module: string; band?: "blocking" | "held" | "warning" | "info"; severity: "error" | "warning" | "info"; file: string | null; line: number | null; message: string }[];
  moduleSummary?: { module: string; status: string; issues: number }[];
  total?: number;
  truncated?: boolean;
  nextStep?: { message: string; command?: string; url?: string };
  error?: string;
  hint?: string;
}

const EXAMPLE_REPOS = [
  { label: "expressjs/express",   url: "https://github.com/expressjs/express",   note: "Node.js server" },
  { label: "supabase/supabase",   url: "https://github.com/supabase/supabase",   note: "Open-source Firebase" },
  // Our own repository is offered only once it is public (distribution.actionPublic).
  ...(distribution.actionPublic ? [{ label: "crclabs-hq/gatetest", url: SOURCE_REPO_URL, note: "GateTest itself" }] : []),
];

// The modules the hosted quick suite runs come from the engine via
// GET /api/scan/preview (generated over typed — the list must not rot when a
// module moves suite). Until that read answers, no list and no count is shown.

const GITHUB_ICON = "M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z";

const POLL_INTERVAL_MS = 2000;
const POLL_DEADLINE_MS = 120_000;

/** Reads the JSON body of an answer; an unreadable one (a gateway's HTML page) is a failed preview with its HTTP status. */
async function readPreviewBody(res: Response): Promise<PreviewResult & { state?: string; id?: string; pollUrl?: string }> {
  const body = (await res.json().catch(() => null)) as (PreviewResult & { state?: string; id?: string; pollUrl?: string }) | null;
  return body ?? { ok: false, error: `The preview service answered HTTP ${res.status} with a reply this page could not read.`, hint: "Try again in a moment." };
}

/** Enqueue the preview, then poll its row until the worker has finished it (ADR-010: no scan runs inside a request). */
async function fetchPreview(repoUrl: string): Promise<PreviewResult> {
  const res = await fetch("/api/scan/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoUrl }),
    signal: timeoutSignal(TIMEOUT_MS.preview),
  });
  const queued = await readPreviewBody(res);
  if (res.status !== 202 || !queued.pollUrl) return queued;
  const deadline = Date.now() + POLL_DEADLINE_MS;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, POLL_INTERVAL_MS));
    const poll = await fetch(queued.pollUrl, { signal: timeoutSignal(TIMEOUT_MS.preview) });
    const body = await readPreviewBody(poll);
    if (body.state === "queued" || body.state === "running") continue;
    // A not-checked or failed row is said as such, never shown as a clean preview.
    if (body.state === "not_checked" && body.error) return { ok: false, error: body.error, hint: body.hint };
    if (body.state === "failed" || body.state === "not_checked" || body.state === "not_found") {
      return { ok: false, error: "The preview could not check this repository.", hint: "Confirm the URL is a public repository, or run it locally: npx -p @gatetest/cli gatetest --suite quick" };
    }
    return body;
  }
  return { ok: false, error: "The preview is still queued after two minutes.", hint: "Try again in a moment, or run it locally: npx -p @gatetest/cli gatetest --suite quick" };
}

function PreviewPageContent() {
  const searchParams = useSearchParams();
  const [repoUrl, setRepoUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState("");
  const [quickModules, setQuickModules] = useState<string[] | null>(null);
  const autoStarted = useRef(false);

  // Ask the endpoint which modules it runs, so the progress panel and the
  // copy describe the engine that will actually judge the repo.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/scan/preview", { signal: timeoutSignal(TIMEOUT_MS.preview) })
      .then((r) => r.json())
      .then((d: { modulesRun?: string[] }) => {
        if (!cancelled && Array.isArray(d.modulesRun) && d.modulesRun.length > 0) setQuickModules(d.modulesRun);
      })
      .catch(() => {
        // The list is cosmetic (the scan itself does not depend on it): when it cannot
        // be read the panel says so and shows no list, never a made-up one.
        if (!cancelled) setQuickModules(null);
      });
    return () => { cancelled = true; };
  }, []);

  async function runScan(url: string) {
    const trimmed = url.trim();
    if (!trimmed) return;
    setLoading(true);
    setResult(null);
    setError("");

    try {
      const data = await fetchPreview(trimmed);
      if (!data.ok) {
        setError(customerApiError(data, "Preview scan failed"));
      } else {
        setResult(data);
      }
    } catch (err) {
      setError(requestErrorMessage(err, "The preview"));
    } finally {
      setLoading(false);
    }
  }

  // Auto-start when ?repo= is present — runs once on mount only
  useEffect(() => {
    if (autoStarted.current) return;
    const repoParam = searchParams.get("repo");
    if (!repoParam) return;
    autoStarted.current = true;
    setRepoUrl(repoParam);
    runScan(repoParam);
  }, [searchParams]); // runScan is defined above; searchParams is stable from Next.js

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    await runScan(repoUrl);
  }

  function tryExample(url: string) {
    setRepoUrl(url);
    runScan(url);
  }

  return (
    <main>
      <PageHero
        eyebrow="Free preview · no card · no signup"
        title={<>Real bugs. Real repos. <span className="text-accent">Right now.</span></>}
        lede="GateTest runs the free suite on the same engine the CLI runs and the precision page measures — against any public GitHub repo — and shows you up to 5 findings, blockers first. Scanned on our scan workers; the result is returned to you and held only in a short-lived queue record, purged within two weeks."
        actions={
          <div className="w-full max-w-2xl">
            <form onSubmit={handleSubmit}>
              <div className="flex gap-2">
                <input
                  id="repo-url-input"
                  type="url"
                  value={repoUrl}
                  onChange={(e: React.ChangeEvent<HTMLInputElement>) => setRepoUrl(e.target.value)}
                  placeholder="https://github.com/owner/repo"
                  aria-label="GitHub repository URL to scan"
                  className="flex-1 min-w-0 px-4 py-3 rounded-xl bg-[var(--surface-solid)] border border-border text-foreground placeholder:text-muted text-sm font-mono focus:outline-none focus:ring-2 focus:ring-accent/40 focus:border-accent/50 transition-all"
                  disabled={loading}
                  required
                />
                <button
                  type="submit"
                  disabled={loading || !repoUrl.trim()}
                  className="btn-cta px-5 py-3 text-sm font-semibold rounded-xl disabled:opacity-40 disabled:cursor-not-allowed whitespace-nowrap"
                >
                  {loading ? "Scanning…" : "Scan free →"}
                </button>
              </div>
              <p className="mt-2 text-xs text-muted">
                Public GitHub repos only. A private repo, or one on Merjax, is scanned through the{" "}
                <Link href="/github/setup" className="text-accent hover:underline">GateTest integration installed on it</Link>, or the CLI.
              </p>
            </form>

            {/* Example repo chips */}
            <div className="mt-6">
              <p className="text-xs text-muted uppercase tracking-wider font-medium mb-3">
                Try a repo you already know
              </p>
              <div className="flex flex-wrap gap-2">
                {EXAMPLE_REPOS.map((ex) => (
                  <button
                    key={ex.url}
                    type="button"
                    onClick={() => tryExample(ex.url)}
                    disabled={loading}
                    className="group flex items-center gap-2 px-3 py-2 rounded-lg bg-[var(--surface-solid)] border border-border hover:border-accent/50 transition-all disabled:opacity-40 disabled:cursor-not-allowed"
                  >
                    <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor" className="text-muted group-hover:text-accent transition-colors shrink-0" aria-hidden="true">
                      <path d={GITHUB_ICON} />
                    </svg>
                    <div className="text-left">
                      <div className="text-xs font-mono text-foreground">{ex.label}</div>
                      <div className="text-2xs text-muted">{ex.note}</div>
                    </div>
                  </button>
                ))}
              </div>
            </div>
          </div>
        }
      />

      <Section narrow>
        {/* Terminal progress — what the CLI prints, so it stays a dark panel */}
        {loading && (
          <div className="rounded-xl bg-panel text-panel-foreground border border-panel-border overflow-hidden mb-8">
            <div className="flex items-center gap-1.5 px-4 py-3 border-b border-panel-border bg-panel-alt">
              <div className="w-3 h-3 rounded-full bg-danger/80" />
              <div className="w-3 h-3 rounded-full bg-warning/80" />
              <div className="w-3 h-3 rounded-full bg-success/80" />
              <span className="ml-3 text-xs text-panel-muted font-mono truncate">
                gatetest preview · free suite · {repoUrl.replace("https://github.com/", "")}
              </span>
            </div>
            <div role="status" aria-busy="true" className="p-5 font-mono text-sm space-y-3">
              <div className="h-1 w-full rounded-full bg-panel-border overflow-hidden" aria-hidden>
                <div className="h-full w-full bg-accent-light/50 animate-pulse" />
              </div>
              <p className="text-panel-foreground">
                {quickModules ? `Running ${quickModules.length} module${quickModules.length === 1 ? "" : "s"} on this repository.` : "Running the free suite on this repository."}
              </p>
              {quickModules ? <p className="text-xs text-panel-muted">{quickModules.join(", ")}</p> : <p className="text-xs text-panel-muted">The module list could not be read.</p>}
              <p className="text-xs text-panel-muted">The engine reports every module together when it finishes, so there is no per-module progress to show.</p>
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="rounded-xl bg-warning/5 border border-warning/30 p-5 mb-8">
            <p className="text-sm font-semibold text-warning mb-1">Scan failed</p>
            <p className="text-sm text-foreground-secondary">{error}</p>
            <button type="button" onClick={() => runScan(repoUrl)} className="mt-3 btn-secondary px-4 py-2 text-sm">Try again</button>
          </div>
        )}

        {/* Results */}
        {result && (
          <PreviewResults
            result={result}
            repoUrl={repoUrl}
            onTryAnother={tryExample}
            exampleRepos={EXAMPLE_REPOS}
          />
        )}

        {/* Idle note */}
        {!result && !loading && (
          <div className="text-center">
            <p className="text-xs text-muted">
              Measured on real repositories →{" "}
              <Link href="/precision" className="text-accent hover:underline">see the precision numbers</Link>
            </p>
          </div>
        )}
      </Section>
    </main>
  );
}

export default function PreviewPage() {
  return (
    <Suspense fallback={
      <main className="flex items-center justify-center py-24">
        <div className="w-6 h-6 border-2 border-accent/30 border-t-accent rounded-full animate-spin" />
      </main>
    }>
      <PreviewPageContent />
    </Suspense>
  );
}
