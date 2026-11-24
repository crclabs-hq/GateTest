/**
 * GateTest Score — public quality score page.
 * /score/:owner/:repo
 *
 * Shows the GateTest score for a scanned PUBLIC repository. A private repository, or one whose visibility
 * was never stated, shows exactly what an unscanned one shows.
 * Embeddable badge available at /api/score?owner=X&repo=Y&format=badge
 */
import Link from "next/link";
import { cache } from "react";
import { notFound } from "next/navigation";
import type { Metadata } from "next";
import { SITE_URL, siteUrl } from "@/app/lib/site-url";
import { GLUECRON_DOOR_PATH } from "@/app/lib/gluecron-door";
import { publicScoreFor, noPublicScore } from "@/app/lib/public-score";
import { canonicalScanHost, repoUrlFor, SCAN_HOSTS } from "@/app/lib/scan-history-store";
import PageHero from "../../../components/site/PageHero";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { validName, supportedHost, scanTarget } = require("../../parse-repo") as {
  scanTarget: (host: string | null, owner: string, repo: string, doorPath: string, base?: string) => { href: string; improveLabel: string; scanLabel: string };
  validName: (owner: string, repo: string, host?: string) => boolean;
  supportedHost: (host: string) => string | null;
};
export const dynamic = "force-dynamic";

// The layout's metadata cannot see the query string, so it names the GitHub
// page. This one (the page's wins) points a Merjax repository at its own
// address, and keeps an address the lookup cannot answer for out of the index.
export async function generateMetadata({
  params,
  searchParams,
}: {
  params: Promise<{ owner: string; repo: string }>;
  searchParams: Promise<{ host?: string | string[] }>;
}): Promise<Metadata> {
  const { owner, repo } = await params;
  const { host: h } = await searchParams;
  const raw = Array.isArray(h) ? h[0] : h;
  const host = raw === undefined ? "github.com" : supportedHost(raw);
  if (!host || !validName(owner, repo, host)) return { robots: { index: false, follow: false } };
  // A lookup that could not run says nothing about the repository: keep that page out of the index.
  if ((await fetchScore(owner, repo, host === "github.com" ? undefined : host)).unavailable) return { robots: { index: false, follow: false } };
  const slug = `${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  return { alternates: { canonical: siteUrl(`/score/${slug}${host === "merjax.com" ? "?host=merjax.com" : ""}`) } };
}

interface ScoreData {
  owner: string;
  repo: string;
  score: number | null;
  grade: string | null;
  label: string | null;
  color: string | null;
  qualifier?: string | null;
  lastScan?: {
    tier: string;
    scannedAt: string;
    ageDays: number;
    // `scan_history` records a single issue count and does not split errors
    // from warnings. The previous `errors`/`warnings` pair came from the
    // auto-fix log (errors_FIXED, warnings_FIXED) — numbers about fixes
    // presented as numbers about the scan.
    issues: number;
  };
  badge?: string;
  readme?: string;
  message?: string;
  /** The lookup could not run (timeout, 429, 5xx, unreadable body): never a score and never "no scans". */
  unavailable?: boolean;
}

// One lookup per request, shared by the page and its metadata.
const fetchScore = cache(async (owner: string, repo: string, host?: string): Promise<ScoreData> => {
  // Read straight from the store, never through our own public URL: the visibility gate lives in
  // publicScoreFor, and no secret travels anywhere. A host this page does not know reads as no score.
  const down: ScoreData = { owner, repo, score: null, grade: null, label: null, color: null, unavailable: true };
  const h = host || "github.com";
  if (!(SCAN_HOSTS as string[]).includes(canonicalScanHost(h))) {
    return noPublicScore(owner, repo) as ScoreData;
  }
  try {
    // owner, repo and host were validated by the caller (letters, digits, `_`, `.`, `-`; a known host).
    return (await publicScoreFor(owner, repo, h)) as ScoreData;
  } catch {
    return down;
  }
});

function GradeRing({ score, grade, color }: { score: number; grade: string; color: string }) {
  const r = 52;
  const circumference = 2 * Math.PI * r;
  const offset = circumference - (score / 100) * circumference;

  return (
    <div className="relative flex items-center justify-center w-40 h-40">
      <svg className="w-40 h-40 -rotate-90" viewBox="0 0 120 120">
        <circle cx="60" cy="60" r={r} fill="none" stroke="var(--border-strong)" strokeWidth="10" />
        <circle
          cx="60" cy="60" r={r} fill="none"
          stroke={color} strokeWidth="10"
          strokeDasharray={circumference}
          strokeDashoffset={offset}
          strokeLinecap="round"
          style={{ transition: "stroke-dashoffset 1s ease" }}
        />
      </svg>
      <div className="absolute text-center">
        <div className="font-display text-4xl font-semibold text-foreground">{grade}</div>
        <div className="text-lg font-bold" style={{ color }}>{score}/100</div>
      </div>
    </div>
  );
}

// A well-formed owner and repo: the characters a git host allows in a name, 1-100 long, never `.` or `..`.
// Anything else (an encoded path, markup, a very long string) is a 404, not a page that prints it back.
const NAME = /^[A-Za-z0-9_.-]{1,100}$/;
const isName = (v: string) => NAME.test(v) && v !== "." && v !== "..";

export default async function ScorePage({
  params,
  searchParams,
}: {
  params: Promise<{ owner: string; repo: string }>;
  searchParams: Promise<{ host?: string | string[] }>;
}) {
  const { owner, repo } = await params;
  const { host: hostParam } = await searchParams;
  // A name no git host allows is a 404, never a page that prints it back (hosts differ in their limits, so the
  // per-host check below still decides the finer cases).
  if (!isName(owner) || !isName(repo)) notFound();
  const hostRaw = Array.isArray(hostParam) ? hostParam[0] : hostParam;
  const host = hostRaw === undefined ? "github.com" : supportedHost(hostRaw);
  // The name is judged by its host's limits (GitHub's when the host is unknown), so an unsupported host
  // with a good name reaches its own state and not "not a repository address".
  const nameOk = validName(owner, repo, host || "github.com");
  // Nothing is looked up for a name or host the lookup cannot answer for.
  const data: ScoreData = nameOk && host
    ? await fetchScore(owner, repo, host === "github.com" ? undefined : host)
    : { owner, repo, score: null, grade: null, label: null, color: null };
  const state = !nameOk ? "invalid" : !host ? "unsupported-host" : data.unavailable ? "unavailable" : data.score !== null ? "result" : "no-scan";
  // GitHub: the free scan. Merjax: the Merjax door, not the playground (see scanTarget).
  const cta = scanTarget(host, owner, repo, GLUECRON_DOOR_PATH, SITE_URL);
  const hostLabel = host === "merjax.com" ? "Merjax" : "GitHub";

  const hasScore = data.score !== null;
  // The free scan reads public github.com repositories only, so the link is built for the page's own
  // host (never a github.com URL for a repository on another host) and is left out where it cannot read it.
  const pageHost = canonicalScanHost(host || "github.com");
  const freeScanUrl = pageHost === "github.com" ? repoUrlFor(pageHost, `${owner}/${repo}`) : null;
  const tierLabel: Record<string, string> = {
    quick: "Quick Scan ($29)",
    full: "Full Scan ($99)",
    scan_fix: "Scan + Fix ($199)",
    nuclear: "Forensic Scan ($399)",
  };

  return (
    <main>
      <PageHero
        eyebrow="Public repository score"
        align="center"
        title={
          <span className="[overflow-wrap:anywhere]">
            <span className="text-muted">{owner}</span>
            <span className="text-muted/50 mx-2">/</span>
            <span>{repo}</span>
          </span>
        }
        lede={nameOk && host ? `GateTest quality score on ${hostLabel} · computed from the latest scan on record` : "GateTest quality score"}
      />

      <div className="max-w-5xl mx-auto px-6 py-16" data-state={state}>
        {state === "invalid" || state === "unsupported-host" ? (
          <div className="card text-center py-16 px-6">
            <h2 className="font-display text-2xl font-bold text-foreground mb-2">{state === "invalid" ? "That is not a repository address" : "That host is not supported"}</h2>
            <p className="text-foreground-secondary mb-8">
              {state === "invalid"
                ? "A repository name can use letters, digits, dots, hyphens and underscores only. Use owner/name, for example expressjs/express."
                : "Scores are only available for repositories on GitHub and Merjax."}
            </p>
            <Link href="/score" className="btn-cta inline-flex min-h-11 items-center px-8 py-3">Look up another repository</Link>
          </div>
        ) : state === "unavailable" ? (
          <div className="card text-center py-16 px-6" role="status">
            <h2 className="font-display text-2xl font-bold text-foreground mb-2">Could not check just now</h2>
            <p className="text-foreground-secondary mb-8 [overflow-wrap:anywhere]">
              We could not look up a score for {owner}/{repo} right now. This says nothing about the repository; try again in a minute.
            </p>
            <Link href={host === "merjax.com" ? `/score/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}?host=merjax.com` : `/score/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`} className="btn-cta inline-flex min-h-11 items-center px-8 py-3">Try again</Link>
          </div>
        ) : hasScore ? (
          <>
            {/* Score card */}
            <div className="card flex flex-col sm:flex-row items-center gap-10 p-8 mb-8">
              <GradeRing
                score={data.score!}
                grade={data.grade!}
                color={data.color!}
              />
              <div className="flex-1 text-center sm:text-left">
                <div className="font-display text-2xl font-bold text-foreground mb-1">{data.label}</div>
                {data.qualifier && <div className="text-sm font-semibold mb-1" style={{ color: data.color! }}>{data.qualifier}</div>}
                <div className="text-muted mb-4">
                  {data.lastScan?.issues} {data.lastScan?.issues === 1 ? "issue" : "issues"} ·{" "}
                  {data.lastScan?.tier ? tierLabel[data.lastScan.tier] || data.lastScan.tier : ""}
                </div>
                <div className="flex flex-wrap gap-3 justify-center sm:justify-start items-center">
                  <a
                    href={cta.href}
                    className="btn-cta inline-flex min-h-11 items-center px-4 py-2 text-sm"
                  >
                    {cta.improveLabel}
                  </a>
                  {data.lastScan && (
                    <span className="px-2 py-2 text-muted text-sm">
                      Last scanned {data.lastScan.ageDays === 0 ? "today" : `${data.lastScan.ageDays}d ago`}
                    </span>
                  )}
                </div>
              </div>
            </div>

            {/* Badge + README embed */}
            <div className="grid sm:grid-cols-2 gap-4 mb-8">
              <div className="card p-5">
                <div className="text-xs text-muted font-semibold uppercase tracking-wider mb-3">Badge preview</div>
                {/* eslint-disable-next-line @next/next/no-img-element */}
                <img
                  src={data.badge}
                  alt="GateTest score badge"
                  width={120}
                  height={20}
                  className="mb-3"
                />
              </div>
              <div className="card p-5 min-w-0">
                <div className="text-xs text-muted font-semibold uppercase tracking-wider mb-3">Add to README</div>
                <pre className="text-xs text-panel-foreground font-mono bg-panel border border-panel-border p-3 rounded-lg overflow-x-auto whitespace-pre-wrap break-all">
                  {data.readme}
                </pre>
              </div>
            </div>

            {/* Score breakdown */}
            <div className="card p-6">
              <div className="text-sm font-semibold text-muted uppercase tracking-wider mb-4">How the score is calculated</div>
              <div className="grid grid-cols-2 sm:grid-cols-3 gap-4 text-sm">
                {[
                  { label: "Start", value: "100", note: "base score" },
                  { label: "Issues", value: `−${Math.min(50, (data.lastScan?.issues || 0) * 5)}`, note: `−5 each (max −50)` },
                  { label: "Modules passed", value: "up to +10", note: "pass rate × 10" },
                  { label: "Fix tier bonus", value: ["scan_fix", "nuclear"].includes(data.lastScan?.tier || "") ? "+5" : "+0", note: "Scan + Fix / Forensic" },
                  { label: "Staleness", value: (data.lastScan?.ageDays || 0) > 7 ? `−${Math.floor(((data.lastScan?.ageDays || 0) - 7) / 7) * 5}` : "−0", note: `−5/week after 7d` },
                  { label: "Final score", value: String(data.score), note: data.label || "" },
                ].map((r) => (
                  <div key={r.label} className="text-center p-3 rounded-lg bg-surface-light border border-border">
                    <div className="text-lg font-bold text-foreground tabular-nums">{r.value}</div>
                    <div className="text-foreground-secondary text-xs">{r.label}</div>
                    <div className="text-muted text-xs mt-0.5">{r.note}</div>
                  </div>
                ))}
              </div>
            </div>
          </>
        ) : (
          /* No scan yet */
          <div className="card text-center py-16 px-6">
            <div className="font-display text-6xl font-semibold text-muted/30 mb-4" aria-hidden="true">?</div>
            <h2 className="font-display text-2xl font-bold text-foreground mb-2">No scans found</h2>
            <p className="text-foreground-secondary mb-8 [overflow-wrap:anywhere]">
              There is no public score for {owner}/{repo}. Scores are shown only for public repositories that GateTest has scanned; a private repository&apos;s results are never shown here.
            </p>
            {/* The free scan, started for this repository: nothing here is for sale, so no pricing link.
                A repository on another host goes to that host's own door (scanTarget), never to a scan that cannot start. */}
            {freeScanUrl ? (
              <Link
                href={`/playground?repo=${encodeURIComponent(freeScanUrl)}`}
                className="btn-cta inline-block px-8 py-3"
              >
                Scan this repo free →
              </Link>
            ) : (
              <a
                href={cta.href}
                className="btn-cta inline-block px-8 py-3"
              >
                {cta.scanLabel}
              </a>
            )}
          </div>
        )}
        <p className="mt-8 text-center text-sm text-muted">
          <Link href="/" className="inline-flex min-h-11 items-center hover:text-foreground transition-colors">&larr; Back to GateTest</Link>
        </p>
      </div>
    </main>
  );
}
