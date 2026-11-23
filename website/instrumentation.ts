// Next.js instrumentation entry-point.
//
// Loaded automatically by Next.js on every request before route
// handlers run. Sentry's Next.js SDK uses this hook to register its
// per-runtime init (server / edge). The actual init bodies live in
// sentry.server.config.ts / sentry.edge.config.ts; we re-import them
// here so Next.js sees them.

export async function register() {
  if (process.env.NEXT_RUNTIME === "nodejs") {
    await import("./sentry.server.config");
    // Read the box's real memory limits once at start and say loudly if the configured budget does not hold
    // (the unit file is installed by bootstrap, not by a deploy, so new code can run under old limits).
    const { liveMemoryBudget } = await import("./app/lib/scan-memory-live");
    liveMemoryBudget();
    // A deploy restart hands running scans back to the queue instead of
    // killing them mid-run (app/lib/scan-shutdown.js).
    const { installShutdownHandler } = await import("./app/lib/scan-shutdown");
    installShutdownHandler(async () => ({
      sql: (await import("./app/lib/db")).getDb(),
      queueStore: await import("./app/lib/scan-queue-store"),
    }));
  }
  if (process.env.NEXT_RUNTIME === "edge") {
    await import("./sentry.edge.config");
  }
}

// Re-export Sentry's request-error handler so server-side render
// failures get captured. Without this, server-component throws appear
// as 500s in the customer's browser with no stack trace anywhere.
export { captureRequestError as onRequestError } from "@sentry/nextjs";
