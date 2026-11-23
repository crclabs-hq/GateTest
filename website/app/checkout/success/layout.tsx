import type { Metadata } from "next";
import { siteUrl } from "@/app/lib/site-url";

// The page is a client component, which cannot export `metadata`; this
// server layout carries the title, description and canonical instead so the
// route stops falling back to the generic site title.
export const metadata: Metadata = {
  robots: { index: false, follow: false },
  title: "Checkout — GateTest",
  description:
    "We confirm your checkout with Stripe, then start your scan or show what your subscription includes.",
  alternates: { canonical: siteUrl("/checkout/success") },
};

export default function CheckoutSuccessLayout({
  children,
}: {
  children: React.ReactNode;
}) {
  return children;
}
