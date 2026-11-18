/**
 * The shapes /api/admin/triage answers with, and the layer vocabulary the
 * page draws. One definition for the page, the result view and the plain-text
 * export (triage-copy.ts).
 */

export type Layer = "source" | "server" | "browser" | "build" | "mixed" | "unknown";
export type Confidence = "high" | "medium" | "low";
export type Severity = "error" | "warning" | "info";

export interface Finding {
  module: string;
  severity: Severity;
  detail: string;
}

export interface ModuleBrief {
  name: string;
  status: string;
  issues: number;
}

export interface LayerResult {
  ok: boolean;
  totalIssues: number;
  failedModules: number;
  topFindings: Finding[];
  modulesBrief?: ModuleBrief[];
  error?: string;
}

export interface TriageResponse {
  ok: true;
  triagedAt: string;
  durationMs: number;
  inputs: { repoUrl: string; liveUrl: string; serverUrl: string };
  verdict: {
    layer: Layer;
    confidence: Confidence;
    headline: string;
    rationale: string;
    recommendedNext: string;
  };
  layers: {
    source: LayerResult;
    server: LayerResult;
    browser: LayerResult;
  };
  markdown: string;
}

/** Every layer a verdict can name, in the order the verdict card lists them. */
export const LAYERS: readonly Layer[] = ["source", "server", "browser", "build", "mixed", "unknown"];

/** The three layers triage actually scans. */
export const SCANNED_LAYERS = ["source", "server", "browser"] as const;
