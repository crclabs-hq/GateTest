/** Public site grade page: /site/:domain (GT-D.8, D-AN) — dark behind GATETEST_GRADE_PAGES_ENABLED === "1". */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { getDb } from "@/app/lib/db";
import { siteUrl } from "@/app/lib/site-url";
import { customerReason } from "@/app/lib/not-checked-copy";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
import { gradePagesEnabled as isGradePagesEnabled } from "@/app/lib/grade-page";
import { resolveSiteGradePage } from "@/app/lib/grade-page-site";
import RescanButton from "./RescanButton";

type SiteModel = { domain: string; grade: string | null; gradeColor: string | null; score: number | null; countLabel: string | null; gradeNote: string | null; scannedAt: string | null; modulesChecked: number; modulesTotal: number; notChecked: Array<{ name: string; reason: string }>; notCheckedMore: number };
type SiteResult = { kind: "not_found" } | { kind: "page"; model: SiteModel; guard: { eligible: boolean; canonicalPath: string; badgeState: string; canShowPassingGrade: boolean; disclosure: string | null }; headers: Record<string, string> };

export const dynamic = "force-dynamic";
type Params = Promise<{ domain: string }>;
const load = async (params: Params): Promise<SiteResult> =>
  resolveSiteGradePage({ domain: (await params).domain, env: process.env, getSql: getDb, isEnabled: isGradePagesEnabled }) as Promise<SiteResult>;

export async function generateMetadata({ params }: { params: Params }): Promise<Metadata> {
  const found = await load(params);
  if (found.kind !== "page" || !found.guard.eligible) return { robots: { index: false, follow: false } };
  const { model, guard, headers } = found;
  const robotsTag = String(headers["X-Robots-Tag"] || "");
  const indexable = robotsTag.includes("index") && !robotsTag.includes("noindex");
  const title = `${model.domain}: ${model.grade ? `grade ${model.grade}` : "grade not checked"} - GateTest`;
  const description = model.grade
    ? `Grade ${model.grade} for ${model.domain} from a requested untrusted scan, with unchecked modules disclosed on the page.`
    : `A requested scan of ${model.domain}. No grade is claimed: the page lists what was not checked.`;
  const url = siteUrl(guard.canonicalPath || `/site/${model.domain}`);
  const ogImg = siteUrl(`/api/grade/og?kind=site&domain=${encodeURIComponent(model.domain)}`);
  return withDefaultOgImage({
    title, description, robots: { index: indexable, follow: indexable }, alternates: { canonical: url },
    openGraph: { title, description, url, type: "website", siteName: "GateTest", images: [{ url: ogImg, width: 1200, height: 630 }] },
    twitter: { card: "summary_large_image", title, description, images: [ogImg] },
  });
}
export default async function SiteGradePage({ params }: { params: Params }) {
  const found = await load(params);
  if (found.kind !== "page" || !found.guard.eligible) notFound();
  const { model: m, guard } = found;
  const date = m.scannedAt ? m.scannedAt.slice(0, 10) : "date not recorded";
  const incomplete = !m.grade || !guard.canShowPassingGrade || m.notChecked.length > 0;
  return (
    <main id="main" className="mx-auto w-full max-w-3xl px-4 py-10 sm:px-6 sm:py-16" style={{ color: "var(--foreground)" }}>
      <p className="font-mono text-sm break-all" style={{ color: "var(--muted)" }}>Scan of a public website</p>
      <h1 className="mt-1 text-2xl font-semibold tracking-tight break-words sm:text-4xl">{m.domain}</h1>
      {incomplete && <div role="status" className="mt-6 rounded-xl border px-4 py-3 text-sm" style={{ background: "var(--surface-solid)", borderColor: "var(--border-strong)" }}><strong>NOT CHECKED:</strong> {guard.disclosure || m.gradeNote || "Some checks did not complete; no passing grade is claimed."}</div>}
      <section aria-labelledby="grade-h" className="mt-8 flex flex-col items-start gap-6 rounded-2xl border p-5 sm:flex-row sm:items-center sm:p-8" style={{ background: "var(--surface-solid)", borderColor: "var(--border-strong)", boxShadow: "var(--shadow-lg)" }}>
        <div role="img" aria-label={m.grade ? `Grade ${m.grade}` : "Grade not checked"} className="flex h-28 w-28 shrink-0 items-center justify-center rounded-full text-5xl font-bold" style={{ border: `8px solid ${m.gradeColor ?? "var(--muted)"}`, color: "var(--foreground)" }}>{m.grade ?? "-"}</div>
        <div className="min-w-0">
          <h2 id="grade-h" className="text-lg font-semibold">{m.grade ? `Grade ${m.grade}` : "Grade not checked"}{m.score !== null ? ` (${m.score}/100)` : ""}</h2>
          {m.gradeNote && <p className="mt-1" style={{ color: "var(--foreground-secondary)" }}>{m.gradeNote}</p>}
          {m.countLabel && <p className="mt-1 text-sm" style={{ color: "var(--muted)" }}>{m.countLabel}</p>}
          <p className="mt-3 text-sm" style={{ color: "var(--muted)" }}>Scanned {date}. {m.modulesChecked} of {m.modulesTotal} modules produced a result.</p>
        </div>
      </section>
      <RescanButton kind="site" domain={m.domain} />
      <section aria-labelledby="nc-h" className="mt-8">
        <h2 id="nc-h" className="text-lg font-semibold">Not checked</h2>
        {m.notChecked.length === 0 ? <p className="mt-2" style={{ color: "var(--foreground-secondary)" }}>Every module in this scan produced a result.</p> : (
          <ul className="mt-3 overflow-hidden rounded-xl border" style={{ borderColor: "var(--border)" }}>
            {m.notChecked.map((n, i) => <li key={`${n.name}-${i}`} className="flex flex-col gap-1 border-t px-4 py-3 first:border-t-0 sm:flex-row sm:gap-4" style={{ borderColor: "var(--border)" }}><span className="font-mono text-sm break-all sm:w-56 sm:shrink-0">{n.name}</span><span style={{ color: "var(--foreground-secondary)" }}>{customerReason(n.reason, n.name)}</span></li>)}
          </ul>
        )}
        {m.notCheckedMore > 0 && <p className="mt-2 text-sm" style={{ color: "var(--muted)" }}>And {m.notCheckedMore} more modules not checked.</p>}
      </section>
      <p className="mt-10 text-sm" style={{ color: "var(--muted)" }}>This page shows counts only: no code and no file paths.</p>
    </main>
  );
}
