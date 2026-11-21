"use client";

import Link from "next/link";
import type { ReactNode } from "react";
import { useSalesGate } from "./useSalesStatus";

/**
 * The "start a scan" call to action for signed-in and checkout-exit pages.
 * While sales are open it goes to the price table; paused, loading or
 * unreadable, it goes to the free scan instead, so no page points a customer
 * at a plan that is not on sale (docs/onboarding-audit/05-synthesis.md, PR 5).
 * One definition: the dashboard, the intelligence page and the checkout
 * cancel page all use this, never a literal /#pricing href.
 */
export default function NewScanLink({ className, children }: { className: string; children: ReactNode }) {
  const gate = useSalesGate();
  const href = gate.state === "open" ? "/#pricing" : "/playground";
  return <Link href={href} className={className}>{children}</Link>;
}
