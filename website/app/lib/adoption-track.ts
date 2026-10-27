/**
 * Typed entry point for booking a funnel event from a route handler
 * (GT-D.1). The logic lives in adoption-ref.js / adoption-events.js (plain
 * CJS, tested directly); this file only gives the routes one typed import.
 *
 *   await trackFunnel(req, "claim", { kind: "scan", id: scanId });
 *
 * Reads the channel the page repeated in `x-gt-ref` (adoption-client.ts),
 * books the event with it (or "unattributed"), never throws and never fails
 * the request.
 */

/* eslint-disable @typescript-eslint/no-require-imports */
const adoptionRef = require("./adoption-ref") as {
  trackFunnel: (
    headers: { get(name: string): string | null } | null | undefined,
    event: string,
    subject?: { kind: string; id: unknown },
  ) => Promise<{ recorded: boolean; duplicate?: boolean; reason?: string }>;
};
/* eslint-enable @typescript-eslint/no-require-imports */

type FunnelEvent = "playground" | "claim" | "checkout" | "app_install" | "app_first_scan";

export async function trackFunnel(
  req: { headers: { get(name: string): string | null } },
  event: FunnelEvent,
  subject?: { kind: string; id: unknown },
) {
  return adoptionRef.trackFunnel(req.headers, event, subject);
}
