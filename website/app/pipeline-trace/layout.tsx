import type { Metadata } from "next";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

export const metadata: Metadata = withDefaultOgImage({
  title:
    "Pipeline Trace — find where in your deploy chain the update is stuck · GateTest",
  description:
    "GateTest's pipeline-trace workflow checks source HEAD, last CI run, last deployment, and the live URL — then localises divergence. For the 'I pushed it 4 hours ago and it's still not live' case.",
  keywords: [
    "deploy pipeline trace",
    "CI deploy live skew",
    "stuck deployment",
    "GitHub Actions trace",
    "hosting deploy lag",
    "edge cache stale",
    "deploy divergence",
    "GateTest pipeline trace",
  ],
  // A staff-run tool, linked from nowhere and not in the sitemap: reachable, not indexed.
  robots: { index: false, follow: true },
  alternates: {
    canonical: "/pipeline-trace",
  },
  openGraph: {
    title:
      "Pipeline Trace — find where in your deploy chain the update is stuck",
    description:
      "Source HEAD, CI, deploy, live — four probes, one verdict. A 10-rule cascade points at the exact stage holding your update. Operator-console tool today.",
    url: "/pipeline-trace",
    siteName: "GateTest",
    type: "website",
  },
  twitter: {
    card: "summary_large_image",
    title: "GateTest Pipeline Trace — find where deploys get stuck",
    description:
      "Source HEAD, CI, deploy, live — four probes, one verdict. A 10-rule cascade.",
  },
});

export default function PipelineTraceLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return children;
}
