/**
 * Public grade page: /r/:owner/:repo (GT-D.8, D-AN).
 *
 * DARK: exists only while GATETEST_GRADE_PAGES_ENABLED is exactly "1". Off, the
 * route is notFound() before any database read (resolveGradePage checks the flag
 * first). Not linked from any nav, sitemap or footer. Reads one stored scan of a
 * public repository; private or unknown visibility is a 404. See lib/grade-page.js.
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDb } from "@/app/lib/db";
import { siteUrl } from "@/app/lib/site-url";
import { customerReason } from "@/app/lib/not-checked-copy";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import GradeRescanButton from "@/app/components/GradeRescanButton";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { resolveGradePage } = require("@/app/lib/grade-page") as {
  resolveGradePage: (p: {
    owner: string;
    repo: string;
    env?: Record<string, string | undefined>;
    getSql: () => unknown;
  }) => Promise<
    | { kind: "not_found" }
    | {
      kind: "page";
      model: GradeModel;
      guard: {
        eligible: boolean;
        canonicalPath: string;
        badgeState: string;
        canShowPassingGrade: boolean;
        disclosure: string | null;
      };
      headers: Record<string, string>;
    }
  >;
};

export const dynamic = "force-dynamic";

interface GradeModel {
  repository: string;
  grade: string | null;
  gradeColor: string | null;
  score: number | null;
  countLabel: string | null;
  summary: string | null;
  scannedAt: string | null;
  commit: string | null;
  modulesChecked: number;
  modulesTotal: number;
  notChecked: Array<{ name: string; reason: string }>;
  notCheckedMore: number;
  untrusted: boolean;
}

type Params = Promise<{ owner: string; repo: string }>;

async function load(params: Params) {
  const { owner, repo } = await params;
  return resolveGradePage({ owner, repo, env: process.env, getSql: getDb });
}

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const found = await load(params);
  if (found.kind !== "page" || !found.guard.eligible) return { robots: { index: false, follow: false } };
  const { model, guard, headers } = found;
  const robotsTag = String(headers["X-Robots-Tag"] || "");
  const indexable = robotsTag.includes("index") && !robotsTag.includes("noindex");
  const title = `${model.repository}: ${model.grade ? `grade ${model.grade}` : "grade not checked"} - GateTest`;
  const description = model.grade
    ? `Grade ${model.grade} for ${model.repository} from a requested scan, with what was not checked listed on the page.`
    : `A requested scan of ${model.repository}. No grade is given: the page lists what was not checked.`;
  const url = siteUrl(guard.canonicalPath || `/r/${model.repository}`);
  const [ogOwner, ogRepo] = model.repository.split("/");
  const ogImg = ogOwner && ogRepo ? siteUrl(`/api/grade/og?kind=repo&owner=${encodeURIComponent(ogOwner)}&repo=${encodeURIComponent(ogRepo)}`) : null;
  return withDefaultOgImage({
    title,
    description,
    robots: { index: indexable, follow: indexable },
    alternates: { canonical: url },
    openGraph: { title, description, url, type: "website", siteName: "GateTest", ...(ogImg ? { images: [{ url: ogImg, width: 1200, height: 630 }] } : {}) },
    twitter: { card: ogImg ? "summary_large_image" : "summary", title, description, ...(ogImg ? { images: [ogImg] } : {}) },
  });
}

export default async function GradePage({ params }: { params: Params }) {
  const { owner, repo } = await params;
  const found = await resolveGradePage({ owner, repo, env: process.env, getSql: getDb });
  if (found.kind !== "page" || !found.guard.eligible) notFound();
  const { model: m, guard } = found as {
    kind: "page";
    model: GradeModel;
    guard: { canShowPassingGrade: boolean; disclosure: string | null };
  };
  const date = m.scannedAt ? m.scannedAt.slice(0, 10) : "date not recorded";

  return (
    <main
      id="main"
      className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6 sm:py-16"
      style={{ color: "var(--foreground)" }}
    >
      <p className="font-mono text-sm break-all" style={{ color: "var(--muted)" }}>
        Scan of a public repository
      </p>
      <h1 className="mt-1 text-2xl font-semibold tracking-tight break-words sm:text-4xl">{m.repository}</h1>

      <section
        aria-labelledby="grade-h"
        className="mt-8 flex flex-col items-start gap-6 rounded-2xl border p-5 sm:flex-row sm:items-center sm:p-8"
        style={{ background: "var(--surface-solid)", borderColor: "var(--border-strong)", boxShadow: "var(--shadow-lg)" }}
      >
        <div
          role="img"
          aria-label={m.grade ? `Grade ${m.grade}` : "Grade not checked"}
          className="flex h-28 w-28 shrink-0 items-center justify-center rounded-full text-5xl font-bold"
          style={{ border: `8px solid ${m.gradeColor ?? "var(--muted)"}`, color: "var(--foreground)" }}
        >
          {m.grade ?? "-"}
        </div>
        <div className="min-w-0">
          <h2 id="grade-h" className="text-lg font-semibold">
            {m.grade ? `Grade ${m.grade}` : "Grade not checked"}
            {m.score !== null ? ` (${m.score}/100)` : ""}
          </h2>
          {m.summary && <p className="mt-1" style={{ color: "var(--foreground-secondary)" }}>{m.summary}</p>}
          {!guard.canShowPassingGrade && guard.disclosure && (
            <p className="mt-1 text-sm" style={{ color: "var(--muted)" }}>{guard.disclosure}</p>
          )}
          {m.countLabel && <p className="mt-1 text-sm" style={{ color: "var(--muted)" }}>{m.countLabel}</p>}
          <p className="mt-3 text-sm" style={{ color: "var(--muted)" }}>
            Scanned {date}
            {m.commit ? ` at commit ${m.commit}` : ""}. {m.modulesChecked} of {m.modulesTotal} modules produced a result.
          </p>
        </div>
      </section>

      <GradeRescanButton kind="repo" owner={owner} repo={repo} />

      <section aria-labelledby="nc-h" className="mt-8">
        <h2 id="nc-h" className="text-lg font-semibold">Not checked</h2>
        {m.notChecked.length === 0 ? (
          <p className="mt-2" style={{ color: "var(--foreground-secondary)" }}>
            Every module in this scan produced a result.
          </p>
        ) : (
          <ul className="mt-3 overflow-hidden rounded-xl border" style={{ borderColor: "var(--border)" }}>
            {m.notChecked.map((n, i) => (
              <li
                key={`${n.name}-${i}`}
                className="flex flex-col gap-1 border-t px-4 py-3 first:border-t-0 sm:flex-row sm:gap-4"
                style={{ borderColor: "var(--border)" }}
              >
                <span className="font-mono text-sm break-all sm:w-56 sm:shrink-0">{n.name}</span>
                <span style={{ color: "var(--foreground-secondary)" }}>{customerReason(n.reason, n.name)}</span>
              </li>
            ))}
          </ul>
        )}
        {m.notCheckedMore > 0 && (
          <p className="mt-2 text-sm" style={{ color: "var(--muted)" }}>
            And {m.notCheckedMore} more modules not checked.
          </p>
        )}
      </section>

      <p className="mt-10 text-sm" style={{ color: "var(--muted)" }}>
        This page shows counts only: no code and no file paths.
      </p>
    </main>
  );
}
