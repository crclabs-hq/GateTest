/**
 * Pure classification of the arena repo's PR list for /testing (page.tsx).
 * No JSX and no fetch here, so every state and its copy is unit-testable with
 * fixture PR lists (tests/testing-arena-state.test.js).
 *
 * Doctrine 1 and 6: the page says what the data shows and what it could not
 * check. Bug PRs with NO fix PR at all in the window mean the automated fixer
 * is not running; that is stated plainly and the fix rate is "not measured"
 * (a rate needs at least one attempted fix), never a 0% tile. The cadence is
 * read from the observed bug timestamps, never typed.
 */
import type { PullRequest } from "./arena-fetch";

export interface Cycle {
  patternId: string | null;
  bugPr: PullRequest;
  fixPr: PullRequest | null;
  injectedAt: string;
  fixOpenedAt: string | null;
  mergedAt: string | null;
  timeToFixMs: number | null;
  outcome: "fixed" | "fix-pending" | "fix-failed" | "no-fix-yet";
}

export type ArenaState = "no-cycles" | "fixer-idle" | "fixes-attempted";

function extractPatternId(body: string | null): string | null {
  if (!body) return null;
  const match = body.match(/arena-cycle-marker pattern=([A-Za-z0-9-]+)/);
  return match ? match[1] : null;
}

const t = (iso: string): number => new Date(iso).getTime();

export function isFixPr(p: PullRequest): boolean {
  return /^(fix\(ai-ci-fixer\)|ai-ci-fixer:|arena\(fix\))/.test(p.title);
}

export function buildCycles(prs: PullRequest[]): Cycle[] {
  const bugPrs = prs.filter((p) => /^arena\(bug\):/.test(p.title));
  const fixPrs = prs.filter(isFixPr);
  return bugPrs.slice(0, 40).map((bug) => {
    const bugTime = t(bug.created_at);
    const candidate = fixPrs
      .filter((f) => t(f.created_at) > bugTime)
      .sort((a, b) => t(a.created_at) - t(b.created_at))[0];
    const mergedAt = candidate?.merged_at ?? null;
    let outcome: Cycle["outcome"];
    if (mergedAt) outcome = "fixed";
    else if (candidate && candidate.state === "open") outcome = "fix-pending";
    else if (candidate && candidate.state === "closed") outcome = "fix-failed";
    else outcome = "no-fix-yet";
    return {
      patternId: extractPatternId(bug.body),
      bugPr: bug,
      fixPr: candidate ?? null,
      injectedAt: bug.created_at,
      fixOpenedAt: candidate?.created_at ?? null,
      mergedAt,
      timeToFixMs: candidate && bugTime ? t(candidate.created_at) - bugTime : null,
      outcome,
    };
  });
}

export function aggregate(cycles: Cycle[]) {
  const total = cycles.length;
  const count = (o: Cycle["outcome"]) => cycles.filter((c) => c.outcome === o).length;
  const fixed = count("fixed");
  const failed = count("fix-failed");
  const open = count("fix-pending");
  const waiting = count("no-fix-yet");
  const attempted = fixed + failed + open;
  const fixTimes = cycles
    .filter((c) => c.outcome === "fixed" && c.timeToFixMs !== null)
    .map((c) => c.timeToFixMs as number)
    .sort((a, b) => a - b);
  const median = fixTimes.length > 0 ? fixTimes[Math.floor(fixTimes.length / 2)] : null;
  // A rate needs at least one attempted fix; before that it is not measured.
  const successRate = attempted > 0 ? Math.round((fixed / total) * 100) : null;
  const lastFixedAt = cycles
    .filter((c) => c.outcome === "fixed" && c.mergedAt)
    .map((c) => c.mergedAt as string)
    .reduce<string | null>((latest, iso) => (latest === null || t(iso) > t(latest) ? iso : latest), null);
  return { total, fixed, failed, open, waiting, attempted, pending: open + waiting, median, successRate, lastFixedAt };
}

/** Median gap between consecutive injected bugs, from the timestamps; null under two bugs. */
export function observedCadenceMs(cycles: Cycle[]): number | null {
  const times = cycles.map((c) => t(c.injectedAt)).filter(Number.isFinite).sort((a, b) => b - a);
  const gaps: number[] = [];
  for (let i = 0; i + 1 < times.length; i++) gaps.push(times[i] - times[i + 1]);
  if (gaps.length === 0) return null;
  gaps.sort((a, b) => a - b);
  return gaps[Math.floor(gaps.length / 2)];
}

export function formatDuration(ms: number | null): string {
  if (ms === null || Number.isNaN(ms)) return "—";
  if (ms < 60_000) return `${Math.round(ms / 1000)}s`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)} min`;
  return `${Math.round(ms / 3_600_000)} hr`;
}

export function classifyArena(prs: PullRequest[]) {
  const cycles = buildCycles(prs);
  const stats = aggregate(cycles);
  const anyFixPr = prs.some(isFixPr);
  const state: ArenaState =
    cycles.length === 0 ? "no-cycles" : !anyFixPr ? "fixer-idle" : "fixes-attempted";
  return { cycles, stats, state, cadenceMs: observedCadenceMs(cycles) };
}

/** The one plural helper for this page's counted nouns. */
export function plural(n: number, noun: string): string {
  return `${n} ${noun}${n === 1 ? "" : "s"}`;
}

/** The one sentence for the idle state: plain, no internal names. */
export function fixerIdleNotice(total: number): string {
  const subject = total === 1 ? "this seeded bug is" : `these ${total} seeded bugs are`;
  return `The automated fixer is not running at the moment; ${subject} waiting. Not checked: fix rate.`;
}

/** Known cause for zero merged fixes when fix PRs exist; null when the data does not say. */
export function inferStalledReason(stats: { fixed: number; open: number; failed: number }): string | null {
  if (stats.fixed > 0) return null;
  if (stats.open > 0) return "a fix PR is open but none has merged yet";
  if (stats.failed > 0) return "the fixer's attempts did not merge";
  return null;
}

/** The cadence sentence, only from observed timestamps; null when it cannot be observed. */
export function cadenceSentence(cadenceMs: number | null): string | null {
  if (cadenceMs === null || cadenceMs <= 0) return null;
  return `Bugs have been injected about every ${formatDuration(cadenceMs)} (median gap between the cycles shown).`;
}
