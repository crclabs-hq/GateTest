import type { Metadata } from "next";
import { contentMetadata } from "@/app/lib/seo/schema";

export const metadata: Metadata = contentMetadata({
  title: "Free website security scan — GateTest",
  description: "Scan any public URL for missing security headers, TLS misconfig, exposed files, accessibility and SEO problems. Free preview.",
  path: "/scan/url",
});

export default function ScanUrlLayout({ children }: { children: React.ReactNode }) {
  return children;
}
