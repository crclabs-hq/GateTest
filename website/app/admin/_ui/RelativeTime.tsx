"use client";

/**
 * <RelativeTime> — "4m ago" that keeps moving, with the absolute time in
 * `title` and `dateTime`. The formatting is lib/relative-time.js (the one
 * definition); the clock is useNow (one shared interval per page).
 *
 * A missing or unparseable time renders `unknown` (default "unknown time"),
 * never a blank and never "just now".
 */

import { absoluteTime, formatRelative, toEpochMs } from "../../lib/relative-time";
import { useNow } from "./useNow";

export interface RelativeTimeProps {
  /** ISO string, epoch ms, epoch seconds or Date. */
  value: string | number | Date | null | undefined;
  /** What to print when there is no time. */
  unknown?: string;
  /** Words before the relative part, e.g. "Read" → "Read 12s ago". */
  prefix?: string;
  className?: string;
}

export function RelativeTime({ value, unknown = "unknown time", prefix, className }: RelativeTimeProps) {
  const now = useNow();
  const ms = toEpochMs(value);
  if (ms === null) return <span className={className}>{prefix ? `${prefix} ${unknown}` : unknown}</span>;
  const abs = absoluteTime(ms) ?? "";
  // Server render and hydration print the absolute time; the client then
  // switches to the relative form on the shared clock's first tick.
  const text = now === null ? abs : formatRelative(ms, now) ?? abs;
  return (
    <time dateTime={new Date(ms).toISOString()} title={abs} className={className}>
      {prefix ? `${prefix} ${text}` : text}
    </time>
  );
}
