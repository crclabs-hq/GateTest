import type { Metadata } from "next";
import { withDefaultOgImage } from "@/app/lib/seo/schema";

export const metadata: Metadata = withDefaultOgImage({
  title: "Free website security scan — GateTest",
  description:
    "Scan any public URL for missing security headers, TLS misconfig, exposed files, accessibility and SEO problems. Free preview.",
  alternates: { canonical: "/scan/url" },
  openGraph: {
    title: "Free website security scan — GateTest",
    description:
      "Scan any public URL for missing security headers, TLS misconfig, exposed files, accessibility and SEO problems.",
    url: "/scan/url",
    siteName: "GateTest",
    type: "website",
  },
});

export default function ScanUrlLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
