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
  trackInstallation: (
    headers: { get(name: string): string | null } | null | undefined,
    event: string,
    installationId: unknown,
    verify: (id: string) => Promise<string>,
  ) => Promise<{ recorded: boolean; duplicate?: boolean; reason?: string }>;
  makeInstallationVerifier: (deps: {
    createAppJwt: () => string;
    githubApi: (method: string, path: string, token: string) => Promise<{ status: number; data?: unknown }>;
  }) => (id: string) => Promise<InstallationVerdict>;
  installationIdOf: (v: unknown) => string | null;
};
/* eslint-enable @typescript-eslint/no-require-imports */

type InstallationVerdict = "verified" | "not_verified" | "not_checked";

type FunnelEvent = "playground" | "claim" | "checkout" | "app_install" | "app_first_scan";

export async function trackFunnel(
  req: { headers: { get(name: string): string | null } },
  event: FunnelEvent,
  subject?: { kind: string; id: unknown },
) {
  return adoptionRef.trackFunnel(req.headers, event, subject);
}

export const installationIdOf = adoptionRef.installationIdOf;

/**
 * Book a GitHub App installation event, but only for an installation GitHub
 * confirms exists (the callback is an unauthenticated GET, so its id is a
 * claim). `verify` is shared by the events of one request so GitHub is asked
 * once. A malformed or unverifiable id books nothing and logs that it was not
 * counted.
 */
export async function trackInstallation(
  req: { headers: { get(name: string): string | null } },
  event: "app_install" | "app_first_scan",
  installationId: unknown,
  verify: (id: string) => Promise<InstallationVerdict>,
) {
  return adoptionRef.trackInstallation(req.headers, event, installationId, verify);
}

/** Ask GitHub, with the App's JWT, whether this App has an installation with that id. */
export async function verifyInstallation(id: string): Promise<InstallationVerdict> {
  const { createAppJwt, githubApi } = await import("./github-app");
  return adoptionRef.makeInstallationVerifier({ createAppJwt, githubApi })(id);
}
