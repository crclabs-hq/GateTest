import type { Metadata } from "next";
import { getCountryBySlug } from "../countries";
import { countryMetadata } from "./seo";

interface LayoutParams {
  params: Promise<{ country: string }>;
}

/**
 * Per-country metadata (title, description, canonical "/for/<slug>", Open
 * Graph). The definition lives in ./seo.ts, shared with the page.
 */
export async function generateMetadata({ params }: LayoutParams): Promise<Metadata> {
  const { country } = await params;
  const data = getCountryBySlug(country);
  if (!data) {
    return { title: "Country not found — GateTest" };
  }
  return countryMetadata(data);
}

export default function CountryLayout({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
