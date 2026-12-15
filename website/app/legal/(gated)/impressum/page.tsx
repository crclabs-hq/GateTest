import type { Metadata } from "next";
import { notFound } from "next/navigation";
import LegalDocument from "../../../components/legal/LegalDocument";
import { buildDoc } from "./impressum-content";
import { isPublished } from "../../_pages";
import { COMPANY } from "../../_facts";
import { siteUrl } from "@/app/lib/site-url";

/*
 * Gated (app/legal/_pages.js): until _facts.js COMPANY holds the registered
 * company's details this route is a 404 and nothing links to it, so nobody is
 * shown a legal notice with gaps. It opens in the commit that records them.
 */
const OPEN = isPublished("impressum");

export const metadata: Metadata = OPEN
  ? {
      alternates: { canonical: siteUrl("/legal/impressum") },
      title: "Impressum / Legal Notice — GateTest",
      description: "Who operates GateTest: the registered company, its address, and how to reach it.",
    }
  : { robots: { index: false, follow: false } };

export default function Page() {
  if (!OPEN) notFound();
  return <LegalDocument doc={buildDoc(COMPANY)} current="/legal/impressum" />;
}
