import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./sla-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/sla") },
  title: "Service Level Agreement — GateTest",
  description:
    "What GateTest measures about its own availability, what counts as an outage, and the service credit a subscription earns for one.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/sla" />;
}
