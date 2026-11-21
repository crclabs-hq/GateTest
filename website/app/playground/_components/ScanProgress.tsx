"use client";

import { useId } from "react";
import { publicModuleName } from "@/app/lib/module-label";
import { StateGlyph, type GlyphState } from "@/app/components/StateGlyph";

/**
 * The running free scan (docs/onboarding-audit/05-synthesis.md §3 Progress,
 * §7 PR 3): a progressbar that counts FINISHED modules only, and beside it,
 * as a sibling, the named module list it is described by.
 *
 * The list is a sibling referenced by `aria-describedby`, never a child: a
 * progressbar's children are presentational, so names inside it would never
 * be announced. No timer and no percentage: the bar is one segment per
 * module, filled when that module finished. Nothing here is a live region:
 * announcing every module as it lands is noise to a screen reader, and the
 * result announces completion once (page.tsx, "Scan complete"). Segments are SVG shapes in the
 * ink colour, so both themes draw the same structure.
 *
 * The numbers come from lib/scan-progress.js (`progressView`), the one
 * definition of what counts as progress.
 */

export interface ProgressRow {
  name: string;
  glyph: GlyphState;
  word: string;
}

export interface ProgressViewModel {
  now: number;
  max: number;
  text: string;
  rows: ProgressRow[];
  notInSuite: number;
}

const SEGMENT_GAP = 4;

/**
 * The count in words. "N of M" only while M is a total the stream gave and the
 * run is short of it; with no known total the model's `max` is just the number
 * finished, and "7 of 7" would claim a total nobody announced, so it reads
 * "7 modules done" (also what a finished run honestly says).
 */
export function progressCountText(now: number, max: number): string {
  return now < max ? `${now} of ${max} modules done` : `${now} ${now === 1 ? "module" : "modules"} done`;
}

function Segments({ now, max }: { now: number; max: number }) {
  const n = Math.max(max, 1);
  const width = 100 / n;
  return (
    <svg viewBox="0 0 100 8" preserveAspectRatio="none" className="block h-2 w-full text-[var(--v2-fg)]" aria-hidden="true" focusable="false">
      {Array.from({ length: n }, (_, i) => (
        <rect
          key={i}
          x={i * width + (i === 0 ? 0 : SEGMENT_GAP / 2)}
          y={1}
          width={Math.max(width - SEGMENT_GAP, 1)}
          height={6}
          rx={1}
          fill={i < now ? "currentColor" : "none"}
          stroke="currentColor"
          strokeWidth={0.6}
          vectorEffect="non-scaling-stroke"
        />
      ))}
    </svg>
  );
}

export function ScanProgress({ view, labels = {} }: { view: ProgressViewModel; labels?: Record<string, string> }) {
  const listId = useId();
  const headingId = useId();
  const countText = progressCountText(view.now, view.max);
  return (
    <section aria-labelledby={headingId} className="card p-5 space-y-3" data-scan-progress="">
      <h2 id={headingId} className="text-base font-semibold text-foreground">
        Scanning. {countText}.
      </h2>
      <div
        role="progressbar"
        aria-label="Modules finished"
        aria-valuemin={0}
        aria-valuemax={view.max}
        aria-valuenow={view.now}
        aria-valuetext={countText}
        aria-describedby={listId}
      >
        <Segments now={view.now} max={view.max} />
      </div>
      <ul id={listId} className="space-y-1.5 text-sm">
        {view.rows.map((row) => (
          <li key={row.name} className="flex flex-wrap items-center justify-between gap-x-3 gap-y-0.5" data-module={row.name}>
            <span className="font-mono text-foreground">
              {publicModuleName(row.name)}
              {labels[row.name] && <span className="ml-2 font-sans text-xs text-muted">{labels[row.name]}</span>}
            </span>
            <StateGlyph state={row.glyph} label={row.word} className="text-xs text-foreground-secondary" />
          </li>
        ))}
      </ul>
      {view.notInSuite > 0 && (
        <p className="text-xs text-muted">
          {view.notInSuite} modules are not in the free suite. They are listed on the result and never counted as progress.
        </p>
      )}
    </section>
  );
}
