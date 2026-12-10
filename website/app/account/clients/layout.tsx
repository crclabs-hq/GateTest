import type { Metadata } from "next";
import { siteUrl } from "@/app/lib/site-url";

export const metadata: Metadata = {
  title: "Clients — GateTest",
  description: "Group repositories into branded clients, with per-client scan counts and report exports.",
  robots: { index: false, follow: false },
  alternates: { canonical: siteUrl("/account/clients") },
};

export default function AccountClientsLayout({ children }: { children: React.ReactNode }) {
  return children;
}
