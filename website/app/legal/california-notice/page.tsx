import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./california-notice-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/california-notice") },
  title: "California Notice — GateTest",
  description:
    "The notice at collection and the privacy rights of California residents under the CCPA and CPRA.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/california-notice" />;
}
