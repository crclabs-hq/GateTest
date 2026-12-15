import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./dmca-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/dmca") },
  title: "DMCA / Copyright — GateTest",
  description:
    "How to report content on GateTest that you believe infringes your copyright, and how to answer a report made against you.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/dmca" />;
}
