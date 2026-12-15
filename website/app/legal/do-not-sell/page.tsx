import type { Metadata } from "next";
import LegalDocument from "../../components/legal/LegalDocument";
import { DOC } from "./do-not-sell-content";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/legal/do-not-sell") },
  title: "Do Not Sell or Share — GateTest",
  description:
    "GateTest does not sell or share personal information. What that means, and how to make a request anyway.",
};

export default function Page() {
  return <LegalDocument doc={DOC} current="/legal/do-not-sell" />;
}
