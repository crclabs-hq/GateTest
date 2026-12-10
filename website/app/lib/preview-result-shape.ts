/**
 * Shapes a finished free-suite scan row (scan_queue.result_json, written by the worker) into the
 * body POST /api/scan/preview used to answer in-request. One shaper, so the polled answer and the
 * old synchronous answer carry the same fields (ADR-010 stage 3, GT-F.116). Pure: no engine, no I/O.
 */

import { freeSuiteResultFindings, type PreviewFinding, type SeverityBand } from "@/app/lib/preview-finding";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const freeSuite = require("@/app/lib/free-suite") as {
  FREE_SUITE_LABEL: string;
  emptyRunReasonOf: (r: unknown) => "busy" | "budget" | null;
  tallyBands: (findings: PreviewFinding[]) => Record<SeverityBand, number>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const gateVerdict = require("@/app/lib/gate-verdict") as {
  partialSummaryOf: (r: unknown) => { status: "PARTIAL" | "NOT_CHECKED"; sentence: string } | null;
  checkedOf: (r: unknown) => "full" | "partial" | "not_checked";
};

// The one "scanners are busy" sentence (scan-error.js), shared with the playground stream.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const scanError = require("@/app/lib/scan-error") as { scanErrorView: (code: string) => { sentence: string } };

export const PREVIEW_TOP_FINDINGS = 5;
const LOCAL_CLI = "npx -p @gatetest/cli gatetest --suite quick";

interface ModuleRow { name: string; status?: string; issues?: number; skipped?: unknown }
interface ScanRow { modules?: ModuleRow[]; engine?: string; engineUsed?: string; duration?: number }

export function freeNextStep(total: number, cutSentence?: string | null): { message: string; command: string; url: string } {
  const base = total > PREVIEW_TOP_FINDINGS
    ? `Showing the top ${PREVIEW_TOP_FINDINGS} of ${total}. Run the CLI locally to see every finding, or scan again on /playground.`
    : "Run the CLI locally for the full report, or scan again on /playground.";
  return { message: cutSentence ? `${cutSentence} ${base}` : base, command: LOCAL_CLI, url: "/playground" };
}

/** A run that scanned nothing is `not_checked` (503 body), never `ok: true` with zero findings. */
export function shapePreviewResult(result: ScanRow, repo: string): { status: number; body: Record<string, unknown> } {
  const emptyReason = freeSuite.emptyRunReasonOf(result);
  if (emptyReason) {
    return { status: 503, body: { ok: false, code: "not_checked", reason: emptyReason, checked: "not_checked", message: `${scanError.scanErrorView("busy").sentence} Or run it locally: ${LOCAL_CLI}` } };
  }
  const modules = Array.isArray(result.modules) ? result.modules : [];
  // runScan records the engine as `engine`; the dispatcher's own name for it is `engineUsed`.
  const engineUsed = result.engine === "cli" || result.engineUsed === "cli" ? "cli" : "runTier";
  const findings = freeSuiteResultFindings({ ...result, engineUsed } as Parameters<typeof freeSuiteResultFindings>[0]);
  const counts = freeSuite.tallyBands(findings);
  const partial = gateVerdict.partialSummaryOf(result);
  return {
    status: 200,
    body: {
      ok: true,
      repo,
      durationMs: typeof result.duration === "number" ? result.duration : null,
      engine: engineUsed,
      modulesRun: modules.filter((m) => !m.skipped).map((m) => m.name),
      moduleSummary: modules.map((m) => ({ module: m.name, status: m.status, issues: m.issues || 0 })),
      suite: freeSuite.FREE_SUITE_LABEL,
      checked: gateVerdict.checkedOf(result),
      partial,
      findings: findings.slice(0, PREVIEW_TOP_FINDINGS),
      total: findings.length,
      blocking: counts.blocking,
      counts,
      truncated: findings.length > PREVIEW_TOP_FINDINGS,
      nextStep: freeNextStep(findings.length, partial && partial.sentence),
      feedback: { email: SUPPORT_EMAIL, hint: "Wrong result, missing finding, or anything confusing — email us and include the repo URL." },
    },
  };
}
