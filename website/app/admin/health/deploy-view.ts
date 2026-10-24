/**
 * /admin/health "Deployed build" — the pure half (admin PR #6,
 * docs/admin-audit/05-synthesis.md §4 "Shell" and proof 6). No React, no
 * fetch, so tests/admin-health-truth.test.js runs every branch.
 *
 * GET /api/admin/build-status is parsed here before the page touches it
 * (Engineering Standard §6: every boundary parsed before use). An answer
 * without the readiness relation, or with a mark the console does not know,
 * is unreadable — the panel says so instead of guessing a state.
 *
 * Stale means deployed ≠ main, never age (lib/admin-build-status.ts is the
 * one definition; this file only reads its answer).
 */

import { isMarkKind, type MarkKind } from "../_ui/marks";

export type MainStatus = "ahead" | "behind" | "identical" | "diverged" | "unknown";

export interface DeployView {
  deployedCommit: string;
  deployedShortCommit: string;
  builtAt: string | null;
  buildStale: boolean | null;
  relation: { mark: MarkKind; text: string };
  main: {
    status: MainStatus;
    behindBy: number | null;
    aheadBy: number | null;
    commit: string | null;
    checked: boolean;
    reason: string | null;
  };
}

const MAIN_STATUSES: readonly MainStatus[] = ["ahead", "behind", "identical", "diverged", "unknown"];

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}
const str = (v: unknown): string | null => (typeof v === "string" && v.length > 0 ? v : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

/** Parse a build-status answer; null when it is not one this page can read. */
export function parseDeployView(body: unknown): DeployView | null {
  if (!isRecord(body) || !isRecord(body.relation) || !isRecord(body.main)) return null;
  const { relation, main } = body;
  const deployedCommit = str(body.deployedCommit);
  const deployedShortCommit = str(body.deployedShortCommit);
  const text = str(relation.text);
  const status = main.status;
  if (!deployedCommit || !deployedShortCommit || !text || !isMarkKind(relation.mark)) return null;
  if (typeof status !== "string" || !(MAIN_STATUSES as readonly string[]).includes(status)) return null;
  const stale = body.buildStale;
  return {
    deployedCommit,
    deployedShortCommit,
    builtAt: str(body.builtAt),
    buildStale: stale === true || stale === false ? stale : null,
    relation: { mark: relation.mark, text },
    main: {
      status: status as MainStatus,
      behindBy: num(main.behindBy),
      aheadBy: num(main.aheadBy),
      commit: str(main.commit),
      checked: main.checked === true,
      reason: str(main.reason),
    },
  };
}

const commits = (n: number | null): string => (n === null ? "commits" : `${n} commit${n === 1 ? "" : "s"}`);

/**
 * The "Stale" fact in words — yes / no / cannot tell, with the reason. Never
 * "fresh" on an uncompared build. "No" only when deployed = main (stale is
 * false for nothing else — lib/admin-build-status.ts isBuildStale); a build
 * ahead of main is "Yes" and names what main lacks (it runs unmerged code).
 */
export function staleWord(view: DeployView): { mark: MarkKind; text: string } {
  if (view.buildStale === false) return { mark: "pass", text: "No — main has nothing this build lacks" };
  if (view.buildStale === true) {
    if (view.main.status === "ahead") return { mark: "high", text: `Yes — this build has ${commits(view.main.aheadBy)} main lacks` };
    return { mark: "high", text: `Yes — main has ${commits(view.main.behindBy)} this build lacks` };
  }
  return { mark: "notrun", text: `Cannot tell — ${view.main.reason ?? "main could not be compared"}` };
}
