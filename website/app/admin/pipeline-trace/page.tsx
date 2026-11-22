"use client";

// Pipeline Trace — paste a repo URL + a live URL and find out where in the
// deploy chain the latest update is stuck. Probes 4 stages in parallel.
// Auth: operator must be logged in via /admin (POST 401s otherwise).
import { useState } from "react";
import { LiveScanFeed } from "./LiveScanFeed";
import "../feedback/data-screens.css";
import "./pipeline-trace.css";
import { Untraced } from "./StageFlow";
import { TraceForm } from "./TraceForm";
import { TraceResult } from "./TraceResult";
import type { TraceResponse } from "./types";

const ENDPOINT = "/api/admin/triage/pipeline";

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
      const res = await fetch(ENDPOINT, {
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
    <div className="gt-admin-page gt-ds">
      <header className="gt-page-h">
        <h1>Pipeline Trace</h1>
        <p>
          Paste a repo and the live URL. We check what is on the default branch, what CI did with it, what last
          deployed, and what the live URL is serving, then say where the chain diverged.
        </p>
      </header>

      <TraceForm repoUrl={repoUrl} liveUrl={liveUrl} loading={loading} onRepo={setRepoUrl} onLive={setLiveUrl} onSubmit={handleSubmit} />

      {error ? (
        <p role="alert" className="gt-admin-callout">
          {error}
        </p>
      ) : null}

      {result ? <TraceResult result={result} /> : <Untraced />}

      <LiveScanFeed />

      <p className="gt-ds-hint">
        Pipeline trace reads GitHub&apos;s branch, runs and deployments APIs and probes the live URL directly, so it
        traces GitHub-hosted repositories only. It can&apos;t see inside the host&apos;s build logs, which need
        host-level access. The &lsquo;deploy&rsquo; stage shows a deploy only when the host registers it as a GitHub
        Deployment.
      </p>
    </div>
  );
}
