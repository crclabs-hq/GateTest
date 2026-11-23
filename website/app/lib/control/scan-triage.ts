/**
 * Triage of ONE stored scan (ADR-015 A23): the pure half. It reads nothing and spends nothing.
 *
 * The old triage ran three live scans in a request and correlated them. A stored scan holds one
 * layer (a repository scan is the source layer, a server scan the server layer), so this summarises
 * that layer with the shared correlator and says, as data, that the other layers were not part of
 * the scan: they are NOT CHECKED, never healthy. When the one layer did not complete, the verdict
 * is "the scan did not complete" and the correlator's three-layer reasoning is not applied, since
 * its "all three failed" rule would blame layers that were never run. The AI is not called.
 * Every line of text is passed through `safeLine`/`safeText` before it is stored or shown.
 */

import { isRecord } from "./contracts";
import { safeLine, safeText } from "./read/scan-redact";

/* eslint-disable @typescript-eslint/no-require-imports */
const { correlate, summariseLayer } = require("@/app/lib/triage/correlator.js") as {
  correlate: (i: Record<string, unknown>) => Record<string, unknown>;
  summariseLayer: (raw: unknown, o: { source: string }) => Record<string, unknown>;
};
const { storedGradeWithheldOf } = require("@/app/lib/gate-verdict") as {
  storedGradeWithheldOf: (r: { status?: string; score?: number | null; results?: unknown }) => "PARTIAL" | "NOT_CHECKED" | "REPORT_ONLY" | null;
};
/* eslint-enable @typescript-eslint/no-require-imports */

export type Layer = "source" | "server" | "browser";
export interface TriageFinding { module: string; severity: string; detail: string }
export interface TriageResult {
  scanId: string;
  layersChecked: Layer[];
  layersNotChecked: Array<{ layer: Layer; reason: string }>;
  verdict: { layer: string; confidence: string; headline: string; rationale: string; recommendedNext: string };
  totalIssues: number;
  failedModules: number;
  topFindings: TriageFinding[];
  generatedAt: string;
}
export interface StoredScan { status: string; tier: string; score: number | null; results: unknown }

const NOT_RUN = "this stored scan covers one layer; the other layers were not run";
const FINDINGS_SHOWN = 10;

/** Which layer a stored scan is: the tier word `server` is the server layer, every other scan is the source layer. */
export const layerOf = (tier: string): Layer => (tier === "server" ? "server" : "source");

function incomplete(layer: Layer, why: string): TriageResult["verdict"] {
  return {
    layer: "unknown", confidence: "low",
    headline: "The scan itself did not complete in full",
    rationale: `The ${layer} layer did not finish cleanly (${why}), so nothing can be said about where a problem lives.`,
    recommendedNext: "Re-run the scan and triage the new result.",
  };
}

const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0);
const str = (v: unknown, d = ""): string => (typeof v === "string" ? v : d);

/** The triage of a stored scan. Throws when the row holds no module list at all (a failed job says so). */
export function triageOf(scanId: string, scan: StoredScan, now: Date): TriageResult {
  if (!Array.isArray(scan.results)) throw new Error("this scan stored no module list, so there is nothing to triage");
  const layer = layerOf(scan.tier);
  const withheld = storedGradeWithheldOf({ status: scan.status, score: scan.score, results: scan.results });
  const failed = scan.status !== "completed";
  const checked = withheld === "NOT_CHECKED" ? "not_checked" : withheld === "PARTIAL" ? "partial" : undefined;
  const issues = scan.results.reduce<number>((n, m) => n + (isRecord(m) ? num(m.issues) : 0), 0);
  const raw = { modules: scan.results, totalIssues: issues, ...(checked ? { checked } : {}), ...(failed ? { ok: false, error: `scan ${scan.status}` } : {}) };
  const summary = summariseLayer(raw, { source: layer });
  const empty = { ok: false, totalIssues: 0, failedModules: 0, topFindings: [], error: NOT_RUN };
  const layers = { source: empty, server: empty, browser: empty, [layer]: summary };
  const complete = summary.ok === true;
  const verdict = complete ? correlate(layers) : incomplete(layer, str(summary.error, "no reason recorded"));
  const findings = Array.isArray(summary.topFindings) ? (summary.topFindings as Array<Record<string, unknown>>) : [];
  return {
    scanId,
    layersChecked: [layer],
    layersNotChecked: (["source", "server", "browser"] as const).filter((l) => l !== layer).map((l) => ({ layer: l, reason: NOT_RUN })),
    verdict: {
      layer: str(verdict.layer, "unknown"), confidence: str(verdict.confidence, "low"),
      headline: safeText(verdict.headline, 200) ?? "", rationale: safeText(verdict.rationale, 600) ?? "", recommendedNext: safeText(verdict.recommendedNext, 400) ?? "",
    },
    totalIssues: num(summary.totalIssues), failedModules: num(summary.failedModules),
    topFindings: findings.slice(0, FINDINGS_SHOWN).map((f) => ({ module: str(f.module, layer).slice(0, 80), severity: str(f.severity, "warning").slice(0, 16), detail: safeLine(str(f.module, layer), f.detail) })),
    generatedAt: now.toISOString(),
  };
}

/** A stored job result is a boundary: anything else than the shape above is unreadable, and every text in it is made safe again. */
export function parseTriage(v: unknown): TriageResult | null {
  if (!isRecord(v) || typeof v.scanId !== "string" || !isRecord(v.verdict) || !Array.isArray(v.topFindings)) return null;
  const layers = (a: unknown): Layer[] => (Array.isArray(a) ? a.filter((l): l is Layer => l === "source" || l === "server" || l === "browser") : []);
  const nc = Array.isArray(v.layersNotChecked) ? v.layersNotChecked.filter(isRecord) : [];
  const vd = v.verdict;
  return {
    scanId: v.scanId.slice(0, 80),
    layersChecked: layers(v.layersChecked),
    layersNotChecked: nc.flatMap((x) => (layers([x.layer]).length ? [{ layer: x.layer as Layer, reason: safeText(x.reason, 200) ?? NOT_RUN }] : [])),
    verdict: {
      layer: str(vd.layer, "unknown").slice(0, 16), confidence: str(vd.confidence, "low").slice(0, 16),
      headline: safeText(vd.headline, 200) ?? "", rationale: safeText(vd.rationale, 600) ?? "", recommendedNext: safeText(vd.recommendedNext, 400) ?? "",
    },
    totalIssues: num(v.totalIssues), failedModules: num(v.failedModules),
    topFindings: v.topFindings.filter(isRecord).slice(0, FINDINGS_SHOWN).map((f) => ({
      module: str(f.module).slice(0, 80), severity: str(f.severity, "warning").slice(0, 16), detail: safeLine(str(f.module), f.detail),
    })),
    generatedAt: str(v.generatedAt).slice(0, 40),
  };
}
