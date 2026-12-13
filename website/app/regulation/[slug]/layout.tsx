import type { Metadata } from "next";
import type { ReactNode } from "react";
import { getRegulationBySlug } from "../catalog";
import { contentMetadata } from "@/app/lib/seo/schema";

interface LayoutParams {
  params: Promise<{ slug: string }>;
  children: ReactNode;
}

export async function generateMetadata({ params }: { params: Promise<{ slug: string }> }): Promise<Metadata> {
  const { slug } = await params;
  const reg = getRegulationBySlug(slug);
  if (!reg) return { title: "Regulation not found — GateTest" };
  // Keep description in the 150-160 char band.
  const baseDesc = `${reg.name} (${reg.longName}) — ${reg.jurisdiction.split("—")[0].trim()}. GateTest catches the technical findings ${reg.topThreeModules.join(", ")} for ${reg.name}.`;
  const canonical = `/regulation/${reg.slug}`;
  return {
    ...contentMetadata({
      title: `${reg.name} compliance scanner — ${reg.longName} · GateTest`,
      description: baseDesc.length > 160 ? baseDesc.slice(0, 157) + "..." : baseDesc,
      path: canonical,
      ogType: "article",
    }),
    alternates: { canonical },
  };
}

export default function RegulationLayout({ children }: LayoutParams) {
  return children;
}
