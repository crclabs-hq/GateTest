"use client";

/**
 * <SiteGradeCard> — the A-F website grade on a URL-scan result (GT-D.9).
 *
 * Renders what website/app/lib/site-grade.js decided and nothing more: the
 * overall letter (or "Not graded" with how many categories were checked), the
 * four categories with their own letters, and for any category that was not
 * checked, the reason. The share affordance copies one line carrying the
 * result's existing `?s=` link; no second share mechanism exists.
 */

import { PLATE } from "./scan-report-header";
import { useState } from "react";
import {
  CATEGORIES,
  CATEGORY_LABELS,
  CATEGORY_MEASURES,
  normalizeSiteGrade,
  renderGradeShareText,
} from "@/app/lib/site-grade";
import { completenessOf, partialPhrase } from "@/app/lib/health-score";
import { customerReason } from "@/app/lib/not-checked-copy";
import { GRADE_COLORS, gradeBandClasses, type GradeCategoryKey, type SiteGrade, type SiteGradeCategory } from "./url-scan-flow-types";

// site-grade.js is untyped JS, so its key list reads as string[] here; pin it to the key type.
const CATEGORY_IDS = CATEGORIES as readonly GradeCategoryKey[];

interface SiteGradeCardProps {
  /** Untrusted: a result restored from a shared link may carry a malformed grade. */
  siteGrade: unknown;
  targetUrl: string;
  scannedAt: string;
  /** The result's permalink (the `?s=` link), read when the copy button is pressed. */
  getShareUrl: () => string;
}

/** A category that did not run is the amber band (a passing grade over missing checks), via the one helper. */
const NOT_RUN = gradeBandClasses("C", "partial");
/** The neutral band for a result with no grade, from the one helper. */
const NOT_GRADED = gradeBandClasses(null, "none");

function CategoryTile({ id, category, top }: { id: GradeCategoryKey; category: SiteGradeCategory; top: string[] }) {
  const colors = category.grade ? GRADE_COLORS[category.grade] : null;
  return (
    <li className="border-t border-white/15 py-5">
      <div className="flex items-center justify-between gap-3">
        <h3 className="text-base font-semibold text-foreground">{CATEGORY_LABELS[id]}</h3>
        {category.checked && colors ? (
          <span
            className={`inline-flex items-center justify-center w-9 h-9 rounded-full text-lg font-bold text-white ${colors.bar}`}
            aria-label={`${CATEGORY_LABELS[id]} grade ${category.grade}`}
          >
            {category.grade}
          </span>
        ) : (
          <span className={`text-xs font-medium rounded-full px-2.5 py-1 ring-1 ring-inset ${NOT_RUN.bg} ${NOT_RUN.text} ${NOT_RUN.ring}`}>
            Not checked
          </span>
        )}
      </div>
      {category.checked ? (
        <>
          <p className="text-xs text-muted mt-1 tabular-nums">{category.score}/100</p>
          {top.length > 0 ? (
            <ul className="mt-2 space-y-1.5 text-sm text-foreground">
              {top.map((label) => <li key={label}>{label}</li>)}
            </ul>
          ) : (
            <p className="mt-2 text-sm text-muted">Nothing found in what was measured.</p>
          )}
        </>
      ) : (
        <p className="mt-2 text-xs text-muted">Not checked: {customerReason(category.reason)}</p>
      )}
      <p className="mt-2 text-xs leading-snug text-muted">{CATEGORY_MEASURES[id]}</p>
    </li>
  );
}

export function SiteGradeCard({ siteGrade: raw, targetUrl, scannedAt, getShareUrl }: SiteGradeCardProps) {
  const siteGrade = normalizeSiteGrade(raw) as SiteGrade | null;
  if (!siteGrade) return <MalformedGrade />;
  return <ValidSiteGradeCard siteGrade={siteGrade} targetUrl={targetUrl} scannedAt={scannedAt} getShareUrl={getShareUrl} />;
}

function MalformedGrade() {
  return (
    <section aria-labelledby="site-grade-heading" className={`rounded-3xl border border-border p-6 ring-1 ${NOT_GRADED.bg} ${NOT_GRADED.ring}`}>
      <h2 id="site-grade-heading" className="text-xl font-bold text-foreground">Website grade</h2>
      <p className="text-sm text-muted mt-1">Not graded: this result carried no valid grade.</p>
    </section>
  );
}

function ValidSiteGradeCard({ siteGrade, targetUrl, scannedAt, getShareUrl }: Omit<SiteGradeCardProps, "siteGrade"> & { siteGrade: SiteGrade }) {
  const [copied, setCopied] = useState(false);
  // The same completeness definition and amber band as the scan card: a grade
  // over categories that were not all checked is amber "Passed, N not checked",
  // never green; a failing D/F keeps rose.
  const completeness = completenessOf({ totalModules: siteGrade.totalCategories, checkedModules: siteGrade.checkedCount, notChecked: siteGrade.notChecked });
  const partial = completeness.state === "partial" && siteGrade.grade !== null;
  const colors = siteGrade.grade ? gradeBandClasses(siteGrade.grade, completeness.state) : null;
  const day = typeof scannedAt === "string" ? scannedAt.slice(0, 10) : "";

  async function copyShareText() {
    const text = renderGradeShareText(siteGrade, targetUrl, getShareUrl());
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 2400);
    } catch {
      /* error-ok — clipboard denied; the address bar already carries the result's link */
    }
  }

  return (
    <section
      aria-labelledby="site-grade-heading"
      className={`${PLATE} p-6 sm:p-9 ring-1 ${colors ? `${colors.bg} ${colors.ring}` : `${NOT_GRADED.bg} ${NOT_GRADED.ring}`}`}
    >
      <div className="flex flex-col sm:flex-row sm:items-center gap-6">
        <div className="flex items-center gap-4 shrink-0">
          {siteGrade.grade && colors ? (
            <span
              className={`inline-flex items-center justify-center w-20 h-20 rounded-2xl text-5xl font-bold text-white shadow-md ${colors.bar}`}
              aria-label={`Website grade ${siteGrade.grade}`}
            >
              {siteGrade.grade}
            </span>
          ) : (
            <span className="inline-flex items-center justify-center w-20 h-20 rounded-2xl text-3xl font-bold bg-white/10 text-slate-200" aria-label="Not graded">
              ?
            </span>
          )}
          <div>
            <h2 id="site-grade-heading" className="text-2xl font-semibold tracking-tight text-foreground">Website grade</h2>
            <p className="text-sm text-muted">
              {siteGrade.grade
                ? `${siteGrade.checkedCount} of ${siteGrade.totalCategories} categories checked${partial ? ` · ${partialPhrase(siteGrade.grade, completeness.notCheckedCount)}` : ""}`
                : `Not graded: ${siteGrade.checkedCount} of ${siteGrade.totalCategories} categories checked`}
            </p>
          </div>
        </div>
        <p className="text-sm text-muted sm:flex-1">
          {siteGrade.grade
            ? siteGrade.summary
            : `A grade needs enough measured evidence. ${siteGrade.withheldReason ? `Withheld: ${siteGrade.withheldReason}.` : ""}`}
        </p>
      </div>

      <ul className="mt-7 grid grid-cols-1 sm:grid-cols-2 sm:gap-x-12">
        {CATEGORY_IDS.map((id) => (
          <CategoryTile
            key={id}
            id={id}
            category={siteGrade.categories[id]}
            top={[...siteGrade.categories[id].deductions].sort((a, b) => b.points - a.points).slice(0, 3).map((d) => d.label).filter(Boolean)}
          />
        ))}
      </ul>

      <div className="mt-5 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted">
          Graded from one scan{day ? ` on ${day}` : ""}. A category that could not be measured says so and is never counted as a pass.
        </p>
        <button
          type="button"
          onClick={copyShareText}
          className="text-sm text-accent hover:text-accent-hover font-medium transition-colors focus:outline-none focus-visible:underline"
        >
          {copied ? "Grade copied!" : "Copy grade to share"}
        </button>
      </div>
    </section>
  );
}
