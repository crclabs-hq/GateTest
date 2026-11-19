/**
 * The shapes /admin/pipeline-trace reads: the answer of
 * POST /api/admin/triage/pipeline (lib/pipeline-trace/correlator.js). One
 * home for the page and its panels.
 */

export type Layer = "source" | "ci" | "deploy" | "live" | "edge" | "synced" | "unknown";
export type Confidence = "high" | "medium" | "low";
export type StageName = "source" | "ci" | "deploy" | "live";
export type StageStatus = "in-sync" | "ahead" | "behind" | "unknown";
export type DivergencePoint =
  | "ci-not-built"
  | "ci-failed"
  | "deploy-behind"
  | "deploy-failed"
  | "live-stale"
  | "edge-cache"
  | "in-sync"
  | "no-signal";

export interface StageState {
  ok: boolean;
  sha: string | null;
  shortSha: string | null;
  timestamp: string | null;
  ageMinutes: number | null;
  conclusion?: string | null;
  state?: string | null;
  url?: string | null;
  details?: string[];
  error?: string;
}

export interface Stage {
  name: StageName;
  state: StageState;
  status: StageStatus;
  comparedTo?: "source" | "ci" | "deploy";
}

export interface CommitDelta {
  behind: number;
  commits: Array<{ sha: string; message: string; author?: string }>;
}

export interface TraceResponse {
  ok: true;
  tracedAt: string;
  durationMs: number;
  inputs: { repoUrl: string; liveUrl: string };
  verdict: {
    layer: Layer;
    confidence: Confidence;
    headline: string;
    rationale: string;
    recommendedNext: string;
    divergencePoint: DivergencePoint;
  };
  stages: Stage[];
  commitDelta: CommitDelta | null;
  markdown: string;
}

export const DIVERGENCE_LABEL: Record<DivergencePoint, string> = {
  "ci-not-built": "CI not built",
  "ci-failed": "CI failed",
  "deploy-behind": "Deploy behind",
  "deploy-failed": "Deploy failed",
  "live-stale": "Live stale",
  "edge-cache": "Edge cache",
  "in-sync": "In sync",
  "no-signal": "No signal",
};

export const STAGE_ORDER: StageName[] = ["source", "ci", "deploy", "live"];

/** One place in the canonical chain: the stage the orchestrator returned, or none. A stage that is absent was not checked, never dropped. */
export interface StageSlot {
  name: StageName;
  stage: Stage | undefined;
}

export function stageSlots(stages: Stage[]): StageSlot[] {
  return STAGE_ORDER.map((name) => ({ name, stage: stages.find((s) => s.name === name) }));
}
