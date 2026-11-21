"use client";

import { groupNotChecked } from "@/app/lib/not-checked-reason";
import { browserChecksMissing, notCheckedBesideGrade } from "@/app/lib/site-grade-coverage";

type Entry = { module: string; reason?: string };

/**
 * What did not run, said once per reason: the sentence, then the modules under
 * it, marked NOT CHECKED. Reasons are redacted again here so a result restored
 * from an older link never prints a server path or a tool name.
 */
export function NotCheckedList({ entries, total }: { entries: Entry[]; total?: number }) {
  const groups = groupNotChecked(entries);
  if (groups.length === 0) return null;
  const count = groups.reduce((n, g) => n + g.modules.length, 0);
  return (
    <div className="mt-2 min-w-0 text-xs text-muted" data-testid="not-checked-list">
      <p className="font-medium text-foreground">
        NOT CHECKED: {count}{total ? ` of ${total}` : ""} check{count === 1 ? "" : "s"} did not run
      </p>
      <ul className="mt-1 space-y-1.5">
        {groups.map((g) => (
          <li key={g.reason} className="min-w-0 break-words">
            {g.reason}{" "}
            <span className="font-mono text-foreground-secondary [overflow-wrap:anywhere]">{g.modules.join(", ")}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}

/** Under the website grade: the one coverage statement. No second grade. */
export function GradeCoverage({ notCheckedReasons, siteGrade, totalModules }: { notCheckedReasons?: Entry[]; siteGrade: unknown; totalModules?: number }) {
  const entries = notCheckedBesideGrade(notCheckedReasons ?? [], siteGrade as Parameters<typeof notCheckedBesideGrade>[1]);
  if (entries.length === 0) return null;
  const browser = browserChecksMissing(entries);
  return (
    <section aria-label="Scan coverage" className="rounded-2xl border border-border bg-[var(--surface-solid)] p-5">
      {browser && (
        <p className="text-sm font-medium text-foreground">
          This grade covers the four categories above. The browser checks (JavaScript errors, page rendering, interaction) were not run, so it is not a full check of your site.
        </p>
      )}
      <NotCheckedList entries={entries} total={totalModules} />
    </section>
  );
}
