import type { Metadata } from "next";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  title: "EU readiness scorecards — GateTest",
  description: "EU Cyber Resilience Act and EU AI Act readiness signals, each tied to its article.",
  robots: { index: false, follow: false },
  alternates: { canonical: siteUrl("/account/compliance") },
};

export default function AccountComplianceLayout({ children }: { children: React.ReactNode }) {
  return children;
}
