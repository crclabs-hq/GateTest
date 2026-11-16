/**
 * The shapes /admin/learning reads. One home: the page and its panels import
 * these, and the three routes (api/admin/learning, /refresh, /trend) are what
 * they describe.
 */

interface TrackedModule {
  module: string;
  patternHash: string | null;
  score: number;
  action: "trust" | "downgrade" | "double-down" | "suppress";
  dissentCount: number;
  distinctRepos: number;
  updatedAt: string;
}

interface KindBreakdown { kind: string; n: number; }
interface DissentRow {
  id: number;
  createdAt: string;
  module: string;
  patternHash: string | null;
  kind: string;
  fixPrNumber: number | null;
}

interface LearningData {
  ok: boolean;
  trackedModules?: TrackedModule[];
  kindsBreakdown?: KindBreakdown[];
  recentDissent?: DissentRow[];
  meta?: { windowDays: number };
  error?: string;
}

interface TrendBucket {
  date: string;
  totalDissent: number;
  byModule: Record<string, number>;
  byKind: Record<string, number>;
  distinctRepos: number;
  fpRate: number | null;
}

interface TrendData {
  ok: boolean;
  meta?: { daysBack: number; bucketDays: number; totalDissentRows: number };
  buckets?: TrendBucket[];
  summary?: {
    firstBucketRate: number | null;
    lastBucketRate: number | null;
    deltaPercent: number;
    direction: "no-data" | "insufficient-data" | "improving" | "regressing" | "flat";
  };
  error?: string;
}

interface RefreshStatus {
  ok: boolean;
  lastUpdated: string | null;
  tracked: number;
  minScore: number | null;
  maxScore: number | null;
  lowestScoreModule: string | null;
  error?: string;
}

const KIND_LABEL: Record<string, string> = {
  rolled_back: "Rolled back",
  pr_closed_unmerged: "PR closed unmerged",
  false_positive: "False positive",
  fix_rejected: "Fix rejected",
  comment_downvote: "Comment downvote",
};

export type { TrackedModule, KindBreakdown, DissentRow, LearningData, TrendBucket, TrendData, RefreshStatus };
export { KIND_LABEL };
