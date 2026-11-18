/**
 * Pipeline Trace — small pure formatters extracted from the page so they
 * stay testable and the page stays under its size budget. No React, no
 * state, no colour: a status is a mark kind (shape) and a word, never a hue
 * class, so the admin has one place that decides what an amber mark is.
 */

import type { MarkKind } from "../_ui/marks";
import type { Layer, Stage, StageStatus } from "./types";

// Human-readable age. null → em-dash; <1 → "just now"; minutes / hours / days.
export function humanAge(minutes: number | null): string {
  if (minutes === null || minutes === undefined || Number.isNaN(minutes)) {
    return "—";
  }
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)} min`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} hr`;
  return `${Math.round(minutes / 1440)} days`;
}

/**
 * The mark for a CI conclusion or a deploy state string. Success is the
 * passed orb; a failure is a finding; a run still going is a hollow ring (it
 * has not decided anything yet); anything else is a plain word with no mark.
 */
export function conclusionMark(value: string | null | undefined): MarkKind | null {
  if (!value) return null;
  const v = String(value).toLowerCase();
  if (v === "success" || v === "succeeded") return "pass";
  if (v === "failure" || v === "failed" || v === "error" || v === "cancelled" || v === "timed_out") return "high";
  if (v === "in_progress" || v === "pending" || v === "queued" || v === "running") return "low";
  return null;
}

/** A stage's status as a mark and a word. Behind is a finding; ahead is a warning; unknown is not checked. */
export const STATUS_MARK: Record<StageStatus, { mark: MarkKind; word: string }> = {
  "in-sync": { mark: "pass", word: "In sync" },
  ahead: { mark: "medium", word: "Ahead" },
  behind: { mark: "high", word: "Behind" },
  unknown: { mark: "notrun", word: "Not checked" },
};

/** The layer the chain diverged at. "synced" passed, "unknown" was not decided, any other layer is where it broke. */
export function layerMark(layer: Layer): MarkKind {
  if (layer === "synced") return "pass";
  if (layer === "unknown") return "notrun";
  return "high";
}

/** The gap between two neighbouring stages: same SHA is in sync, different SHAs name the older side, no SHA is not checked. */
export function gapBetween(a: Stage | undefined, b: Stage | undefined): { mark: MarkKind; word: string } {
  if (!a || !b || !a.state.sha || !b.state.sha) return { mark: "notrun", word: "not checked" };
  if (a.state.sha === b.state.sha) return { mark: "pass", word: "in sync" };
  return { mark: "high", word: `${b.name} on older SHA` };
}
