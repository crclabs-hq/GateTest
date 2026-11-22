/**
 * /admin/health — the pure half of the self-test view (admin PR #6,
 * docs/admin-audit/05-synthesis.md §4 "Health", proof 6). No React, no
 * fetch, so tests/admin-health-truth.test.js runs every branch.
 *
 * Rows are keyed by the one roster (SELF_TEST_CHECKS, app/lib/
 * health-composite.js) the route also runs, and each row is in exactly one
 * state, carried by a mark and a word — never by colour:
 *
 *   not run yet  ◌  before any run in this session (was: a primary button
 *                    and a "pending" list that read as progress)
 *   passed       ●  the check ran and answered ok — the only accented mark
 *   warning      ◆  not configured or degraded; the site still runs
 *   failing      ■  configured but broken, or required and missing
 *   not checked  ◌  the run finished without an answer for this id
 */

import { SELF_TEST_CHECKS } from "../../lib/health-composite";
import { MARKS, worstMark, type MarkKind } from "../_ui/marks";

export type CheckStatus = "ok" | "warn" | "fail";

export interface SelfTestCheck {
  id: string;
  label: string;
  status: CheckStatus;
  detail?: string;
  duration?: number;
}

/** GET /api/admin/health — see app/api/admin/health/route.ts. */
export interface SelfTestReport {
  /** env-catalogue ready(): every required variable genuinely set (the Overview's definition). */
  ready: boolean;
  missingRequired: string[];
  checks: SelfTestCheck[];
  duration: number;
  fingerprint: string;
  generated_at: string;
}

export type RowState = "not-run" | "no-result" | CheckStatus;

export interface Row {
  id: string;
  label: string;
  state: RowState;
  mark: MarkKind;
  word: string;
  detail?: string;
  duration?: number;
  fix?: string;
}

const ROW: Record<RowState, { mark: MarkKind; word: string }> = {
  "not-run": { mark: "notrun", word: "Not run yet" },
  "no-result": { mark: "notrun", word: "Not checked" },
  ok: { mark: "pass", word: "Passed" },
  warn: { mark: "high", word: "Warning" },
  fail: { mark: "blocker", word: "Failing" },
};

/**
 * What to do about a warning or a failure, per roster id. Variables are set
 * at /admin/secrets (the console's own store), never by hand on the box.
 */
export const FIXES: Readonly<Record<string, Partial<Record<CheckStatus, string>>>> = Object.freeze({
  env: {
    fail: "Set the named variables at /admin/secrets, apply them to the live app, then run the self-test again. Until then the site is not ready: scans, sign-in or payment break.",
    warn: "Each named variable switches a feature off while unset. /admin/secrets says what each one does.",
  },
  db: {
    fail: "Check DATABASE_URL at /admin/secrets and that the database accepts connections from the box.",
    warn: "Create the missing tables with POST /api/db/init (admin session required), then run the self-test again.",
  },
  "git-host": {
    fail: "Check MERJAX_API_TOKEN (and MERJAX_BASE_URL when not the default; the GLUECRON_ names still work) at /admin/secrets; the token needs API scope.",
    warn: "Set MERJAX_API_TOKEN at /admin/secrets so private Merjax repos can be scanned.",
  },
  payments: {
    fail: "Check STRIPE_SECRET_KEY at /admin/secrets — test keys start sk_test_, live keys sk_live_.",
    warn: "Swap to a live key (sk_live_) before taking real payments.",
  },
  ai: {
    fail: "Check ANTHROPIC_API_KEY at /admin/secrets. Review, auto-fix and the watch cron fail without a working key.",
  },
  modules: {
    fail: "Run `node bin/gatetest.js --list` locally to see which module fails to load and why.",
  },
  scan: {
    fail: "The in-memory scan crashed — the scan engine has a bug. Reproduce it locally with the quick suite.",
    warn: "The scan ran but some modules crashed internally; the detail names how many.",
  },
  auth: {
    warn: "Set the named variables at /admin/secrets to turn the missing sign-in path on.",
  },
});

function rowFor(id: string, label: string, state: RowState, from?: SelfTestCheck): Row {
  const fix = state === "ok" || state === "warn" || state === "fail" ? FIXES[id]?.[state] : undefined;
  return {
    id,
    label,
    state,
    ...ROW[state],
    ...(from?.detail ? { detail: from.detail } : {}),
    ...(typeof from?.duration === "number" ? { duration: from.duration } : {}),
    ...(fix ? { fix } : {}),
  };
}

/** One row per roster check (in roster order), then any check the roster does not know — shown, never dropped. */
export function rowsOf(report: SelfTestReport | null): Row[] {
  const rows: Row[] = SELF_TEST_CHECKS.map((c) => {
    if (!report) return rowFor(c.id, c.label, "not-run");
    const answer = report.checks.find((x) => x.id === c.id);
    if (!answer) {
      return { ...rowFor(c.id, c.label, "no-result"), detail: `The self-test returned no result for check id "${c.id}" — cannot tell.` };
    }
    return rowFor(c.id, c.label, answer.status, answer);
  });
  for (const extra of report?.checks ?? []) {
    if (!SELF_TEST_CHECKS.some((c) => c.id === extra.id)) rows.push(rowFor(extra.id, extra.label || extra.id, extra.status, extra));
  }
  return rows;
}

function isRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function parseCheck(v: unknown): SelfTestCheck | null {
  if (!isRecord(v) || typeof v.id !== "string" || !v.id) return null;
  if (v.status !== "ok" && v.status !== "warn" && v.status !== "fail") return null;
  return {
    id: v.id,
    label: typeof v.label === "string" && v.label ? v.label : v.id,
    status: v.status,
    ...(typeof v.detail === "string" && v.detail ? { detail: v.detail } : {}),
    ...(typeof v.duration === "number" && Number.isFinite(v.duration) ? { duration: v.duration } : {}),
  };
}

/**
 * Parse GET /api/admin/health before the page reads it. Null when the answer
 * is not a report — the page then shows a failed read, never an empty list of
 * checks. A single malformed check is dropped here and its roster row then
 * reads "Not checked", so nothing unparsed can draw a pass.
 */
export function parseSelfTestReport(body: unknown): SelfTestReport | null {
  if (!isRecord(body) || typeof body.ready !== "boolean" || !Array.isArray(body.checks)) return null;
  const checks = body.checks.map(parseCheck).filter((c): c is SelfTestCheck => c !== null);
  const missing = Array.isArray(body.missingRequired) ? body.missingRequired.filter((n): n is string => typeof n === "string") : [];
  return {
    ready: body.ready,
    missingRequired: missing,
    checks,
    duration: typeof body.duration === "number" ? body.duration : 0,
    fingerprint: typeof body.fingerprint === "string" ? body.fingerprint : "unknown",
    generated_at: typeof body.generated_at === "string" ? body.generated_at : "",
  };
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** The self-test headline: the worst row's mark, and a count of every state that is not a pass. */
export function headlineOf(report: SelfTestReport | null): { mark: MarkKind; text: string } {
  if (!report) return { mark: "notrun", text: "Not run yet — nothing runs it on its own; it runs when you press Run self-test" };
  const rows = rowsOf(report);
  const n = (s: RowState) => rows.filter((r) => r.state === s).length;
  const mark = worstMark(rows.map((r) => r.mark)) ?? "notrun";
  if (mark === "pass") return { mark, text: `All ${plural(rows.length, "check")} passed` };
  const parts = [
    n("fail") ? `${n("fail")} failing` : "",
    n("warn") ? plural(n("warn"), "warning") : "",
    n("no-result") ? `${n("no-result")} not checked` : "",
    `${n("ok")} passed`,
  ].filter(Boolean);
  return { mark, text: parts.join(" · ") };
}

/** One row as plain text — glyph AND word, so the state survives a paste where no mark renders. */
export function rowText(r: Row): string {
  const lines = [`- ${MARKS[r.mark].glyph} ${r.word} — ${r.label}${r.detail ? `: ${r.detail}` : ""}`];
  if (r.fix) lines.push(`  - Fix: ${r.fix}`);
  return lines.join("\n");
}

/**
 * The readiness line: Ready is env-catalogue ready() — every required
 * variable genuinely set — the same definition as the Overview and
 * /api/status. It is reported beside the checks, never folded into them.
 */
export function readyLineOf(report: SelfTestReport): { mark: MarkKind; text: string } {
  if (report.ready) return { mark: "pass", text: "Ready — every required variable is set" };
  if (report.missingRequired.length === 0) return { mark: "blocker", text: "Not ready — the self-test did not name which required variable is missing" };
  return { mark: "blocker", text: `Not ready — required not set: ${report.missingRequired.join(", ")}` };
}

/** The whole report as Markdown for a ticket or a chat — every row with its glyph AND its word. */
export function reportMarkdown(report: SelfTestReport): string {
  const head = headlineOf(report);
  const ready = readyLineOf(report);
  return [
    "# GateTest self-test",
    `Run ${report.generated_at} · ${report.duration} ms · fingerprint ${report.fingerprint}`,
    "",
    `${MARKS[head.mark].glyph} ${head.text}`,
    `${MARKS[ready.mark].glyph} ${ready.text}`,
    "",
    ...rowsOf(report).map(rowText),
  ].join("\n");
}
