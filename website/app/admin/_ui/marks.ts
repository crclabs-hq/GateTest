/**
 * The mark table — one definition of every status mark in the owner console
 * (docs/admin-audit/05-synthesis.md §2 "Marks"). Pure data, no React, so
 * tests/admin-primitives.test.js can pin it.
 *
 * Severity is carried by SHAPE, FILL, WEIGHT and LABEL — never by hue. Ink
 * is a token name, not a colour: "ink-1" (strongest ink), "ink-3" (muted),
 * "accent" (the one accented mark: pass). One set serves findings, scans,
 * payments, watches, secrets and integrations.
 */

export const MARK_KINDS = ["blocker", "high", "medium", "low", "pass", "notrun", "failed"] as const;
export type MarkKind = (typeof MARK_KINDS)[number];

export interface MarkSpec {
  /** The glyph the shape stands for, for plain-text exports (CSV, copy). */
  glyph: string;
  /** Default word beside the mark. A mark never stands alone. */
  label: string;
  ink: "ink-1" | "ink-3" | "accent";
  /** Label weight: only Blocker is 600. */
  weight: 400 | 600;
}

export const MARKS: Readonly<Record<MarkKind, MarkSpec>> = Object.freeze({
  blocker: { glyph: "■", label: "Blocker", ink: "ink-1", weight: 600 },
  high: { glyph: "◆", label: "High", ink: "ink-1", weight: 400 },
  medium: { glyph: "◐", label: "Medium", ink: "ink-1", weight: 400 },
  low: { glyph: "○", label: "Low", ink: "ink-3", weight: 400 },
  pass: { glyph: "●", label: "Pass", ink: "accent", weight: 400 },
  notrun: { glyph: "◌", label: "Not run", ink: "ink-3", weight: 400 },
  failed: { glyph: "▍", label: "Read failed", ink: "ink-1", weight: 600 },
});

/** Rank for sorting worst-first: blocker → failed read → high → medium → not run → low → pass. */
export const MARK_RANK: Readonly<Record<MarkKind, number>> = Object.freeze({
  blocker: 0,
  failed: 1,
  high: 2,
  medium: 3,
  notrun: 4,
  low: 5,
  pass: 6,
});

export function isMarkKind(v: unknown): v is MarkKind {
  return typeof v === "string" && (MARK_KINDS as readonly string[]).includes(v);
}

/** The worst of several marks — what a rail signal or a strip cell shows. */
export function worstMark(kinds: readonly MarkKind[]): MarkKind | null {
  let worst: MarkKind | null = null;
  for (const k of kinds) if (worst === null || MARK_RANK[k] < MARK_RANK[worst]) worst = k;
  return worst;
}

/** The sprite symbol id for a mark (MarkSprite defines it, Mark uses it). */
export const markSymbolId = (kind: MarkKind) => `gt-m-${kind}`;
