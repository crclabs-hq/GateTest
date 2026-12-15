import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./ai-transparency-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/ai-transparency") },
  title: "AI Transparency — GateTest",
  description:
    "Where GateTest uses AI and where it does not, what is sent to the AI provider, how long it is kept, and how to keep your code out of it.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/ai-transparency" />;
}
