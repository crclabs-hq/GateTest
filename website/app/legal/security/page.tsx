import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./security-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/security") },
  title: "Security & Disclosure — GateTest",
  description:
    "How to report a security vulnerability in GateTest, what is in scope, and the safe harbour for good-faith research.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/security" />;
}
