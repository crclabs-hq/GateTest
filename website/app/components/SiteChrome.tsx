"use client";

import { usePathname } from "next/navigation";
import Navbar from "./Navbar";
import Footer from "./Footer";
import type { ServerSalesState } from "../lib/sales-state";

/**
 * The site shell, rendered once from app/layout.tsx. Every public page gets
 * the same header and footer; the operator console under /admin has its own
 * chrome and opts out. Pages never import Navbar or Footer directly —
 * tests/site-shell.test.js fails if one does.
 */
const NO_CHROME_PREFIXES = ["/admin"];

/**
 * Onboarding routes keep the header and footer but drop the sister-product
 * banner (onboarding audit 05-synthesis.md §2, PR 6): sign-in and checkout
 * are a single task, not a place to advertise. /connect (the doors, PR 9)
 * follows copy rule 5: no Tallrig on onboarding pages.
 */
const NO_STACK_PREFIXES = ["/login", "/checkout", "/connect"];

function underAny(pathname: string | null, prefixes: string[]): boolean {
  return !!pathname && prefixes.some((p) => pathname === p || pathname.startsWith(`${p}/`));
}

const bare = (pathname: string | null) => underAny(pathname, NO_CHROME_PREFIXES);

export function SiteHeader() {
  const pathname = usePathname();
  if (bare(pathname)) return null;
  return <Navbar />;
}

export function SiteFooter({ salesState }: { salesState: ServerSalesState }) {
  const pathname = usePathname();
  if (bare(pathname)) return null;
  return <Footer stackBar={!underAny(pathname, NO_STACK_PREFIXES)} salesState={salesState} />;
}
