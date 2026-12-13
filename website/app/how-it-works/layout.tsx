import type { Metadata } from "next";
import { TOTAL_MODULES } from "@/app/lib/module-count";
import { contentMetadata } from "@/app/lib/seo/schema";

export const metadata: Metadata = contentMetadata({
  title: "How GateTest works — Architecture, modules, flywheel, tiers",
  description: `${TOTAL_MODULES} modules — deterministic first. A model is called only to generate a fix. The full technical architecture behind GateTest — the static engine, the fix flywheel, the 4-tier deliverable, and the documented limits.`,
  path: "/how-it-works",
  ogType: "article",
  keywords: [
    "GateTest architecture", "how GateTest works", "static code analysis", "AI code review",
    "code fix flywheel", "deterministic scanning", "auto-fix pull requests",
    "Next.js serverless architecture", "GitHub App integration", "Merjax integration",
  ],
});

export default function HowItWorksLayout({ children }: Readonly<{ children: React.ReactNode }>) {
  return children;
}
