import type { ReactNode } from "react";
import { readSalesState, type ServerSalesState } from "@/app/lib/sales-state";
import {
  FREE_SCAN_HREF,
  FREE_SCAN_LABEL,
  PaidOnly as PaidOnlyView,
  ScanCta as ScanCtaView,
  SalesLine as SalesLineView,
} from "./ScanCtaView";

/**
 * Server entry points for the scan / buy call to action: each reads the sales
 * switch (lib/sales-state.ts) unless handed a state. The markup lives in
 * ScanCtaView.tsx, which never reads the env and is what client trees import.
 * Server components only: never import this file from a "use client" tree.
 */
export { FREE_SCAN_HREF, FREE_SCAN_LABEL };

type ScanCtaViewProps = Parameters<typeof ScanCtaView>[0];

export function SalesLine({ state, className = "" }: { state?: ServerSalesState; className?: string }) {
  return <SalesLineView state={state ?? readSalesState()} className={className} />;
}

export function ScanCta({ state, ...rest }: Omit<ScanCtaViewProps, "state"> & { state?: ServerSalesState }) {
  return <ScanCtaView state={state ?? readSalesState()} {...rest} />;
}

/** Children render only while sales are open: price lists and "charged at checkout" lines. */
export function PaidOnly({ state, children, closed = null }: { state?: ServerSalesState; children: ReactNode; closed?: ReactNode }) {
  return <PaidOnlyView state={state ?? readSalesState()} closed={closed}>{children}</PaidOnlyView>;
}
