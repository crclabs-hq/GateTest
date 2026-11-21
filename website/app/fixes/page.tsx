/**
 * /fixes — Public "Fixed by GateTest" registry.
 *
 * Every PR that GateTest ships is logged here as social proof.
 * Server component — fetches data from /api/fixes at render time.
 */

import type { Metadata } from 'next';
import Link from 'next/link';
import PageHero from '../components/site/PageHero';
import Section from '../components/site/Section';
import StatTiles from '../components/site/StatTiles';
import { siteUrl } from "@/app/lib/site-url";
import { withDefaultOgImage } from "@/app/lib/seo/schema";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { salesPaused } = require("../lib/sales-pause") as { salesPaused: () => boolean };

// Nothing can feed this registry today (a fix pull request is delivered only
// by a paid Scan + Fix or Forensic scan, and paid scans are not on sale), so it
// is reachable but not indexed. Reversible: drop `robots` once entries exist.
// og:url is set explicitly so a shared link names this page, not the site root.
export const metadata: Metadata = withDefaultOgImage({
  robots: { index: false, follow: true },
  alternates: { canonical: siteUrl("/fixes") },
  title: 'Fixed by GateTest — Public Fix Registry',
  description: 'Fix pull requests delivered by GateTest, shown anonymously. Empty until paid scans open.',
  openGraph: {
    title: 'Fixed by GateTest — Public Fix Registry',
    description: 'Fix pull requests delivered by GateTest, shown anonymously. Empty until paid scans open.',
    url: siteUrl("/fixes"),
    siteName: 'GateTest',
    type: 'website',
  },
});

// Always dynamically rendered — live data, no static prerender
export const dynamic = 'force-dynamic';
export const revalidate = 60;

interface Fix {
  id: string;
  created_at: string;
  repo_name: string;
  pr_url: string | null;
  tier: string;
  errors_fixed: number;
  warnings_fixed: number;
  modules_fired: string[];
  message: string | null;
}

interface Stats {
  total_fixes: number;
  total_errors_fixed: number;
  total_warnings_fixed: number;
  unique_repos: number;
}

// `failed` separates "the registry answered and is empty" from "it could not be
// read just now": an unreadable registry is not a statement that no fixes exist.
const EMPTY_PAGE = { fixes: [] as Fix[], pagination: { page: 1, pageSize: 50, total: 0, totalPages: 0 }, failed: false };
const FAILED_PAGE = { ...EMPTY_PAGE, failed: true };
const EMPTY_STATS: Stats = { total_fixes: 0, total_errors_fixed: 0, total_warnings_fixed: 0, unique_repos: 0 };

// The registry is read from our own API. If that call cannot complete (the
// API is down, or the public base URL points somewhere unreachable from this
// process) the page renders empty rather than 500ing — a public page must
// never die on its own dependency (Forbidden #15; found by the 2026-09-10
// render pass, where every width returned 500).
async function fetchFixes(page = 1): Promise<{ fixes: Fix[]; pagination: Record<string, number>; failed: boolean }> {
  const base = siteUrl();
  try {
    const res = await fetch(`${base}/api/fixes?page=${page}`, { next: { revalidate: 60 } });
    if (!res.ok) return FAILED_PAGE;
    const data = await res.json();
    return data.ok ? { ...data, failed: false } : FAILED_PAGE;
  } catch {
    return FAILED_PAGE;
  }
}

async function fetchStats(): Promise<Stats> {
  const base = siteUrl();
  try {
    const res = await fetch(`${base}/api/fixes?stats=1`, { next: { revalidate: 60 } });
    if (!res.ok) return EMPTY_STATS;
    const data = await res.json();
    return data.ok ? data.stats : EMPTY_STATS;
  } catch {
    return EMPTY_STATS;
  }
}

const TIER_LABELS: Record<string, { label: string; color: string }> = {
  quick: { label: 'Quick', color: 'text-muted bg-surface-light border border-border' },
  full: { label: 'Full', color: 'text-blue-700 bg-blue-500/10' },
  'scan_fix': { label: 'Scan+Fix', color: 'text-violet-700 bg-violet-500/10' },
  nuclear: { label: 'Forensic', color: 'text-danger bg-danger/10' },
};

function formatDate(iso: string) {
  try {
    return new Date(iso).toLocaleDateString('en-GB', { day: 'numeric', month: 'short', year: 'numeric' });
  } catch {
    return iso.slice(0, 10);
  }
}

function repoShortName(repoName: string) {
  const parts = repoName.split('/');
  return parts[parts.length - 1] || repoName;
}

export default async function FixesPage() {
  const [{ fixes, pagination, failed }, stats] = await Promise.all([fetchFixes(), fetchStats()]);

  return (
    <main>
      <PageHero
        eyebrow={failed ? "Public registry" : fixes.length === 0 ? "Not open yet" : "Public registry"}
        title="Fixed by GateTest"
        lede="Fix pull requests that GateTest has delivered, listed without the repository name. An entry exists only for a fix that was really delivered."
        align="center"
      />

      <Section narrow>
        {/* Stats banner */}
        {stats.total_fixes > 0 && (
          <div className="mb-12">
            <StatTiles
              items={[
                { label: 'PRs shipped', value: stats.total_fixes.toLocaleString() },
                { label: 'Errors fixed', value: stats.total_errors_fixed.toLocaleString() },
                { label: 'Warnings fixed', value: stats.total_warnings_fixed.toLocaleString() },
                { label: 'Unique repos', value: stats.unique_repos.toLocaleString() },
              ]}
            />
          </div>
        )}

        {/* Fix list */}
        {fixes.length === 0 ? (
          <div className="card py-12 px-6 text-muted max-w-[62ch] mx-auto" data-state={failed ? "not-checked" : "empty"}>
            {failed ? (
              <>
                <p className="text-foreground font-semibold">The registry could not be read just now.</p>
                <p className="text-sm mt-2">That says nothing about whether fixes exist. Try again shortly.</p>
              </>
            ) : (
              <>
                <p className="text-foreground font-semibold">This is not a registry with data yet.</p>
                <p className="text-sm mt-2 leading-relaxed">
                  A fix pull request is delivered by the paid Scan + Fix and Forensic scans.{" "}
                  {salesPaused()
                    ? "Paid scans are not on sale yet, so nothing has been recorded and no example entries are shown. Once they open, "
                    : "None has been recorded yet and no example entries are shown. When one is delivered, "}
                  it appears here with its tier, date and the modules that fired, under an anonymous label: the
                  repository name and pull request link are never published.
                </p>
              </>
            )}
          </div>
        ) : (
          <div className="space-y-3">
            {fixes.map((fix) => {
              const tier = TIER_LABELS[fix.tier] ?? { label: fix.tier, color: 'text-muted bg-surface-light border border-border' };
              const modules = (fix.modules_fired ?? []).slice(0, 4);
              const moreModules = (fix.modules_fired ?? []).length - modules.length;

              return (
                <div key={fix.id} className="card p-5">
                  <div className="flex items-start justify-between gap-4 flex-wrap">
                    <div className="flex items-center gap-3 min-w-0">
                      <span className="text-foreground-secondary font-mono text-sm truncate max-w-45" title={fix.repo_name}>
                        {repoShortName(fix.repo_name)}
                      </span>
                      <span className={`px-2 py-0.5 rounded-full text-xs font-medium ${tier.color}`}>
                        {tier.label}
                      </span>
                    </div>
                    <div className="flex items-center gap-3 text-xs text-muted shrink-0">
                      <span>{formatDate(fix.created_at)}</span>
                      {/* PR links are withheld on the public registry — they
                          identify the customer's repo (Craig 2026-06-12). */}
                      {fix.pr_url && (
                        <a
                          href={fix.pr_url}
                          target="_blank"
                          rel="noopener noreferrer"
                          className="text-accent hover:text-accent-hover transition-colors"
                          aria-label={`View PR for ${fix.repo_name}`}
                        >
                          View PR →
                        </a>
                      )}
                    </div>
                  </div>

                  {fix.message && (
                    <p className="text-sm text-foreground-secondary mt-2 line-clamp-2">{fix.message}</p>
                  )}

                  <div className="flex items-center gap-4 mt-3 text-xs text-muted flex-wrap">
                    {fix.errors_fixed > 0 && (
                      <span className="text-danger inline-flex items-center gap-1.5">
                        <span className="inline-block h-2 w-2 rounded-full bg-red-500" aria-hidden />
                        {fix.errors_fixed} error{fix.errors_fixed !== 1 ? 's' : ''} fixed
                      </span>
                    )}
                    {fix.warnings_fixed > 0 && (
                      <span className="text-warning inline-flex items-center gap-1.5">
                        <span className="inline-block h-2 w-2 rounded-full bg-amber-500" aria-hidden />
                        {fix.warnings_fixed} warning{fix.warnings_fixed !== 1 ? 's' : ''} fixed
                      </span>
                    )}
                    {modules.length > 0 && (
                      <div className="flex items-center gap-1 flex-wrap">
                        {modules.map((m) => (
                          <span key={m} className="px-1.5 py-0.5 rounded bg-surface-light border border-border text-foreground-secondary font-mono">
                            {m}
                          </span>
                        ))}
                        {moreModules > 0 && (
                          <span className="text-muted">+{moreModules} more</span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              );
            })}
          </div>
        )}

        {/* Pagination */}
        {pagination.totalPages > 1 && (
          <nav aria-label="Pagination" className="flex justify-center items-center gap-4 mt-8">
            {pagination.page > 1 && (
              <Link
                href={`/fixes?page=${pagination.page - 1}`}
                className="btn-secondary px-4 py-2 text-sm"
              >
                ← Previous
              </Link>
            )}
            <span className="px-4 py-2 text-sm text-muted">
              Page {pagination.page} of {pagination.totalPages}
            </span>
            {pagination.page < pagination.totalPages && (
              <Link
                href={`/fixes?page=${pagination.page + 1}`}
                className="btn-secondary px-4 py-2 text-sm"
              >
                Next →
              </Link>
            )}
          </nav>
        )}

        {/* CTA — no price while paid scans are not on sale; the free scan is the honest next step. */}
        <div className="mt-16 rounded-2xl border border-accent/20 bg-accent/5 px-6 py-8 text-center">
          <h2 className="font-display text-xl sm:text-2xl font-bold tracking-tight text-foreground mb-2">See what GateTest finds in your repo</h2>
          <p className="text-foreground-secondary text-sm mb-6">
            The free scan reads any public repository and lists what it finds. Fix pull requests come with the paid tiers.
          </p>
          <Link href="/playground" className="btn-cta inline-flex items-center gap-2 px-6 py-3">
            Scan a repo free →
          </Link>
        </div>
      </Section>
    </main>
  );
}
