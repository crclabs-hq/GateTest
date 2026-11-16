"use client";

// Pipeline Trace — paste a repo URL + a live URL and find out where in the
// deploy chain the latest update is stuck. Probes 4 stages in parallel.
// Auth: operator must be logged in via /admin (POST 401s otherwise).
import { useState } from "react";
import { LiveScanFeed } from "./LiveScanFeed";
import { TraceForm } from "./TraceForm";
import { TraceResult } from "./TraceResult";
import type { TraceResponse } from "./types";

export default function PipelineTracePage() {
  const [repoUrl, setRepoUrl] = useState("");
  const [liveUrl, setLiveUrl] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<TraceResponse | null>(null);

  const handleSubmit = async (e: React.FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    setError(null);
    setResult(null);
    setLoading(true);
    try {
      const body = {
        repoUrl: repoUrl.trim(),
        liveUrl: liveUrl.trim(),
      };
      const res = await fetch("/api/admin/triage/pipeline", {
        method: "POST",
        credentials: "same-origin",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      if (res.status === 401) {
        setError("Not authenticated — log in via /admin first.");
        return;
      }
      const data = await res.json();
      if (!res.ok || data.error) {
        setError(data.message || data.error || `HTTP ${res.status}`);
        return;
      }
      setResult(data as TraceResponse);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  return (
    <main className="gt-admin-page">
      <nav className="border-b border-gray-200 bg-white px-4 sm:px-6 py-4">
        <div className="max-w-5xl mx-auto flex items-center justify-between">
          <div className="flex items-center gap-3">
            <div className="w-9 h-9 rounded-lg bg-[var(--gt-admin-panel)] border border-[var(--gt-admin-panel-line)] flex items-center justify-center">
              <span className="text-white font-bold text-base font-mono">P</span>
            </div>
            <span className="text-lg font-semibold tracking-tight text-gray-900">Pipeline Trace</span>
          </div>
          <a href="/admin" className="text-sm text-gray-500 hover:text-gray-900 transition-colors">
            Back to admin &rarr;
          </a>
        </div>
      </nav>

      <section className="px-4 sm:px-6 py-6 max-w-5xl mx-auto">
        <header className="mb-6">
          <h1 className="text-2xl sm:text-3xl font-bold tracking-tight text-gray-900">Pipeline Trace</h1>
          <p className="text-sm text-gray-600 mt-1 leading-relaxed">
            Trace the deploy pipeline. Paste a repo + the live URL. We&apos;ll check what&apos;s on the default
            branch, what CI did with it, what last deployed, and what the live URL is actually
            serving — then tell you where the chain diverged.
          </p>
        </header>

        <TraceForm repoUrl={repoUrl} liveUrl={liveUrl} loading={loading} onRepo={setRepoUrl} onLive={setLiveUrl} onSubmit={handleSubmit} />

        {error && (
          <div className="mb-6 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-700">
            {error}
          </div>
        )}

        {result && <TraceResult result={result} onError={setError} />}

        <LiveScanFeed />

        <footer className="mt-12 text-xs text-gray-400 text-center leading-relaxed">
          Pipeline trace reads GitHub&apos;s branch/runs/deployments APIs and probes the live URL
          directly. It can&apos;t see inside the host (Vercel/Netlify build logs require host-level
          auth). The &lsquo;deploy&rsquo; stage uses GitHub Deployments — Vercel and similar hosts
          register there.
        </footer>
      </section>
    </main>
  );
}
