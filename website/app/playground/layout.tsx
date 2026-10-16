import type { Metadata } from "next";
import { siteUrl } from "@/app/lib/site-url";
import { hostedModulesForTier } from "@/app/lib/scan-engine-dispatch";
import { FreeSuiteModulesProvider } from "./free-suite-context";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_TIER } = require("@/app/lib/free-suite") as { FREE_SUITE_TIER: string };

// The page is a client component, which cannot export `metadata`; this
// server layout carries the title, description and canonical instead so the
// route stops falling back to the generic site title.
export const metadata: Metadata = {
  title: "Free Repo Scan — GateTest Playground",
  description:
    "Paste a public GitHub repository URL and run the free suite in your browser. Live module results, a health grade and the top findings in seconds, no sign-up.",
  alternates: { canonical: siteUrl("/playground") },
};

export default function PlaygroundLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  // The free suite's modules from the engine (the same answer the stream
  // route and GET /api/scan/preview give), so the page's copy cannot type a
  // count of its own. Null when the engine is not readable here.
  const modules = hostedModulesForTier(FREE_SUITE_TIER);
  return (
    <FreeSuiteModulesProvider modules={modules && modules.length > 0 ? modules : null}>
      {children}
    </FreeSuiteModulesProvider>
  );
}
