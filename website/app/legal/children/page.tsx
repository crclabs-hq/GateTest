import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./children-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/children") },
  title: "Children's Privacy — GateTest",
  description:
    "GateTest is a developer tool for adults. What we do about personal data from children.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/children" />;
}
