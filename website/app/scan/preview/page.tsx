"use client";

import React, { useState, FormEvent, useEffect, useRef, Suspense } from "react";
import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { PreviewResults } from "./PreviewResults";
import PageHero from "../../components/site/PageHero";
import Section from "../../components/site/Section";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";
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
  { label: "vercel/next.js",      url: "https://github.com/vercel/next.js",      note: "React framework" },
  { label: "expressjs/express",   url: "https://github.com/expressjs/express",   note: "Node.js server" },
  { label: "supabase/supabase",   url: "https://github.com/supabase/supabase",   note: "Open-source Firebase" },
  // Our own repository is offered only once it is public (distribution.actionPublic).
  ...(distribution.actionPublic ? [{ label: "crclabs-hq/gatetest", url: SOURCE_REPO_URL, note: "GateTest itself" }] : []),
];

// The modules the hosted quick suite runs come from the engine via
// GET /api/scan/preview (generated over typed — the list must not rot when a
// module moves suite). These three are only the placeholder shown until that
// fetch resolves; every one of them is in the engine's quick suite.
const PLACEHOLDER_QUICK_MODULES = ["syntax", "secrets", "codeQuality"];

const GITHUB_ICON = "M12 0C5.37 0 0 5.37 0 12c0 5.31 3.435 9.795 8.205 11.385.6.105.825-.255.825-.57 0-.285-.015-1.23-.015-2.235-3.015.555-3.795-.735-4.035-1.41-.135-.345-.72-1.41-1.23-1.695-.42-.225-1.02-.78-.015-.795.945-.015 1.62.87 1.845 1.23 1.08 1.815 2.805 1.305 3.495.99.105-.78.42-1.305.765-1.605-2.67-.3-5.46-1.335-5.46-5.925 0-1.305.465-2.385 1.23-3.225-.12-.3-.54-1.53.12-3.18 0 0 1.005-.315 3.3 1.23.96-.27 1.98-.405 3-.405s2.04.135 3 .405c2.295-1.56 3.3-1.23 3.3-1.23.66 1.65.24 2.88.12 3.18.765.84 1.23 1.905 1.23 3.225 0 4.605-2.805 5.625-5.475 5.925.435.375.81 1.095.81 2.22 0 1.605-.015 2.895-.015 3.3 0 .315.225.69.825.57A12.02 12.02 0 0024 12c0-6.63-5.37-12-12-12z";

async function fetchPreview(repoUrl: string): Promise<PreviewResult> {
  const res = await fetch("/api/scan/preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ repoUrl }),
  });
  return res.json() as Promise<PreviewResult>;
}

function PreviewPageContent() {
  const searchParams = useSearchParams();
  const [repoUrl, setRepoUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [result, setResult] = useState<PreviewResult | null>(null);
  const [error, setError] = useState("");
  const [activeModule, setActiveModule] = useState(-1);
  const [doneModules, setDoneModules] = useState<string[]>([]);
  const [quickModules, setQuickModules] = useState<string[]>(PLACEHOLDER_QUICK_MODULES);
  const autoStarted = useRef(false);

  // Ask the endpoint which modules it runs, so the progress panel and the
  // copy describe the engine that will actually judge the repo.
  useEffect(() => {
    let cancelled = false;
    fetch("/api/scan/preview")
      .then((r) => r.json())
      .then((d: { modulesRun?: string[] }) => {
        if (!cancelled && Array.isArray(d.modulesRun) && d.modulesRun.length > 0) setQuickModules(d.modulesRun);
      })
      .catch(() => {
        // The list is cosmetic (the scan itself does not depend on it): a
        // failed fetch keeps the placeholder modules on screen, explicitly.
        if (!cancelled) setQuickModules(PLACEHOLDER_QUICK_MODULES);
      });
    return () => { cancelled = true; };
  }, []);

  async function runScan(url: string) {
    const trimmed = url.trim();
    if (!trimmed) return;
    setLoading(true);
    setResult(null);
    setError("");
    setActiveModule(0);
    setDoneModules([]);

    // Walk the list across roughly the scan's 12 s budget, whatever its length.
    let idx = 0;
    const stepMs = Math.max(250, Math.floor(10_000 / Math.max(1, quickModules.length)));
    const tick = setInterval(() => {
      if (idx < quickModules.length - 1) {
        setDoneModules((d) => [...d, quickModules[idx]]);
        idx++;
        setActiveModule(idx);
      }
    }, stepMs);

    try {
      const data = await fetchPreview(trimmed);
      if (!data.ok) {
        setError(customerApiError(data, "Preview scan failed"));
      } else {
        setResult(data);
      }
    } catch (err) {
      setError(customerApiError(null, "Network error — please try again"));
    } finally {
      clearInterval(tick);
      setDoneModules([...quickModules]);
      setActiveModule(-1);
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
        lede="GateTest runs the free suite on the same engine the CLI runs and the precision page measures — against any public GitHub repo — and shows you up to 5 findings, blockers first. Scanned in memory; the result is returned to you and not stored on our side."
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
                Public repos only. Private repos require the{" "}
                <Link href="/github/setup" className="text-accent hover:underline">GitHub App</Link>.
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
            <div className="p-5 font-mono text-sm space-y-2">
              {quickModules.map((mod, i) => {
                const done = doneModules.includes(mod);
                const active = i === activeModule;
                return (
                  <div key={mod} className={`flex items-center gap-3 transition-opacity ${i > activeModule && !done ? "opacity-30" : "opacity-100"}`}>
                    <span className={`shrink-0 ${done ? "text-emerald-400" : active ? "text-accent-light" : "text-panel-muted"}`}>
                      {done ? "✓" : active ? "▶" : "·"}
                    </span>
                    <span className={`${done ? "text-emerald-400" : active ? "text-accent-light" : "text-panel-muted"}`}>
                      {mod}
                    </span>
                    {active && (
                      <span className="text-panel-muted text-xs">
                        scanning
                        <span className="inline-flex gap-0.5 ml-1">
                          <span className="animate-bounce" style={{ animationDelay: "0ms" }}>.</span>
                          <span className="animate-bounce" style={{ animationDelay: "150ms" }}>.</span>
                          <span className="animate-bounce" style={{ animationDelay: "300ms" }}>.</span>
                        </span>
                      </span>
                    )}
                    {done && <span className="text-panel-muted text-xs">done</span>}
                  </div>
                );
              })}
            </div>
          </div>
        )}

        {/* Error */}
        {error && (
          <div className="rounded-xl bg-warning/5 border border-warning/30 p-5 mb-8">
            <p className="text-sm font-semibold text-warning mb-1">Scan failed</p>
            <p className="text-sm text-foreground-secondary">{error}</p>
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
