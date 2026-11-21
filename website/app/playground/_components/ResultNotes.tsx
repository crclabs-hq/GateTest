"use client";

import { plural } from "@/app/lib/plural";

export interface ShareTrimNote {
  findingsShown?: number;
  findingsTotal?: number;
  modulesCollapsed?: number;
}

/** "Showing the top 5 of 68 findings" — said whenever fewer findings are listed than the scan counted. */
export function findingsShownLine(shown: number, total: number): string | null {
  return total > shown ? `Showing the top ${shown} of ${plural(total, "finding")}.` : null;
}

/**
 * What a shortened result says about itself. A shared link carries a trimmed
 * copy of the result (lib/share-view.js); the view says so rather than let a
 * shorter list read as the whole scan.
 */
export function SharedTrimNote({ trim }: { trim?: ShareTrimNote | null }) {
  if (!trim) return null;
  const parts: string[] = [];
  if (trim.modulesCollapsed) parts.push(`${plural(trim.modulesCollapsed, "module")} that found nothing ${trim.modulesCollapsed === 1 ? "is" : "are"} not listed`);
  if (trim.findingsShown !== undefined && trim.findingsTotal !== undefined && trim.findingsTotal > trim.findingsShown) {
    parts.push(`only the top ${trim.findingsShown} of ${plural(trim.findingsTotal, "finding")} are listed`);
  }
  if (parts.length === 0) return null;
  const text = parts.join("; ");
  return (
    <p className="text-xs text-muted" data-share-trimmed="">
      This shared link carries a shortened copy: {text}. Run a new scan for the full result.
    </p>
  );
}
