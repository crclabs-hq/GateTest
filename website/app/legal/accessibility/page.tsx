import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./accessibility-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/accessibility") },
  title: "Accessibility — GateTest",
  description:
    "The accessibility standard GateTest builds its website towards, known limitations, and how to report a barrier.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/accessibility" />;
}
