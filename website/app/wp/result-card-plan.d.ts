export function resultCardPlan(result: {
  verdict?: string;
  paywall?: { remainingCount?: number; state?: string; ctaUrl?: string } | null;
} | null | undefined): { score: "full" | "covered_only" | "hidden"; paywall: "none" | "offer" | "closed" };
