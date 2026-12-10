import type { Metadata } from "next";
import { notFound } from "next/navigation";
import LegalDocument from "../../../components/legal/LegalDocument";
import { buildDoc } from "./compliance-content";
import { isPublished } from "../../_pages";
import { COMPANY } from "../../_facts";
import { siteUrl } from "@/app/lib/site-url";

/*
 * Gated (app/legal/_pages.js): until _facts.js COMPANY holds the registered
 * company's details this route is a 404 and nothing links to it, so nobody is
 * shown a legal notice with gaps. It opens in the commit that records them.
 */
const OPEN = isPublished("compliance");

export const metadata: Metadata = OPEN
  ? {
      alternates: { canonical: siteUrl("/legal/compliance") },
      title: "Corporate Compliance — GateTest",
      description: "GateTest's statements on modern slavery, bribery, sanctions and export control, and how to raise a concern.",
    }
  : { robots: { index: false, follow: false } };

export default function Page() {
  if (!OPEN) notFound();
  return <LegalDocument doc={buildDoc(COMPANY)} current="/legal/compliance" />;
}
