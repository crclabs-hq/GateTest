/**
 * The shapes /admin/pipeline-trace reads: the answer of
 * POST /api/admin/triage/pipeline (lib/pipeline-trace/correlator.js). One
 * home for the page and its panels.
 */

type Layer =
  | "source"
  | "ci"
  | "deploy"
  | "live"
  | "edge"
  | "synced"
  | "unknown";
type Confidence = "high" | "medium" | "low";
type StageName = "source" | "ci" | "deploy" | "live";
type StageStatus = "in-sync" | "ahead" | "behind" | "unknown";
type DivergencePoint =
  | "ci-not-built"
  | "ci-failed"
  | "deploy-behind"
  | "deploy-failed"
  | "live-stale"
  | "edge-cache"
  | "in-sync"
  | "no-signal";

interface StageState {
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

interface Stage {
  name: StageName;
  state: StageState;
  status: StageStatus;
  comparedTo?: "source" | "ci" | "deploy";
}

interface CommitDelta {
  behind: number;
  commits: Array<{ sha: string; message: string; author?: string }>;
}

interface TraceResponse {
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

const DIVERGENCE_LABEL: Record<DivergencePoint, string> = {
  "ci-not-built": "CI not built",
  "ci-failed": "CI failed",
  "deploy-behind": "Deploy behind",
  "deploy-failed": "Deploy failed",
  "live-stale": "Live stale",
  "edge-cache": "Edge cache",
  "in-sync": "In sync",
  "no-signal": "No signal",
};

const STAGE_ORDER: StageName[] = ["source", "ci", "deploy", "live"];

export type {
  Layer,
  Confidence,
  StageName,
  StageStatus,
  DivergencePoint,
  StageState,
  Stage,
  CommitDelta,
  TraceResponse,
};
export { DIVERGENCE_LABEL, STAGE_ORDER };
