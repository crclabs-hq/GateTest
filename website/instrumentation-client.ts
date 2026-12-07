// Sentry browser-runtime init for gatetest.io.
//
// Replaces the older sentry.client.config.ts pattern (per
// docs.sentry.io/platforms/javascript/guides/nextjs/). Loaded
// automatically by Next.js when the app boots in the browser.
//
// Privacy contract (ePrivacy / PECR / GDPR; KI 225, GT-F.280):
// - sendDefaultPii stays FALSE unconditionally: no IP address, cookie or user
//   identifier is attached to a browser event.
// - Session Replay is OFF by default and only enabled after explicit,
//   non-expired, version-matched opt-in consent via ConsentBanner /
//   telemetry-consent.ts (with maskAllText and blockAllMedia enforced).
// Error monitoring stays on as essential, scrubbed error reporting.

import * as Sentry from "@sentry/nextjs";
// Shared scrubber — see sentry.server.config.ts for full contract.
// Client-side captures can leak DOM-extracted data (form fields, URL
// query strings, localStorage), so the same redaction rules apply.
import { scrubEvent, scrubBreadcrumb } from "./app/lib/sentry-scrubber";
import { buildSentryReplayOptions, getConsent, hasConsent, subscribeTelemetryConsent } from "./app/lib/telemetry-consent";

const REPLAY_POLICY = { requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 } as const;
const initialReplay = buildSentryReplayOptions(getConsent(), REPLAY_POLICY);

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

  // off-by-default: 2026-11-24 ePrivacy/PECR fail-closed PII posture (docs/ops/FEATURE-SWITCHES.md)
  sendDefaultPii: false,

  // 100% in dev, 10% in prod: Sentry's recommended baseline.
  tracesSampleRate: process.env.NODE_ENV === "development" ? 1.0 : 0.1,

  replaysSessionSampleRate: initialReplay.replaysSessionSampleRate,
  replaysOnErrorSampleRate: initialReplay.replaysOnErrorSampleRate,
  integrations:
    initialReplay.replayEnabled && hasConsent("replay")
      ? [Sentry.replayIntegration({ maskAllText: initialReplay.maskAllText, blockAllMedia: initialReplay.blockAllMedia })]
      : [],

  enableLogs: true,

  release: process.env.NEXT_PUBLIC_SENTRY_RELEASE,

  beforeSend(event) {
    try {
      return scrubEvent(event) as typeof event;
    } catch {
      return null;
    }
  },

  beforeSendTransaction(event) {
    try {
      return scrubEvent(event) as typeof event;
    } catch {
      return null;
    }
  },

  beforeBreadcrumb(breadcrumb) {
    try {
      return scrubBreadcrumb(breadcrumb) as typeof breadcrumb;
    } catch {
      return null;
    }
  },
});

function syncSentryReplayConsent(record: unknown): void {
  const opts = buildSentryReplayOptions(record, REPLAY_POLICY);
  const clientOptions = Sentry.getClient()?.getOptions() as
    | { replaysSessionSampleRate?: number; replaysOnErrorSampleRate?: number }
    | undefined;
  const existing = Sentry.getReplay();
  if (opts.replayEnabled && hasConsent("replay")) {
    if (clientOptions) {
      clientOptions.replaysSessionSampleRate = opts.replaysSessionSampleRate;
      clientOptions.replaysOnErrorSampleRate = opts.replaysOnErrorSampleRate;
    }
    if (existing) existing.start();
    else Sentry.addIntegration(Sentry.replayIntegration({ maskAllText: opts.maskAllText, blockAllMedia: opts.blockAllMedia }));
    return;
  }
  if (clientOptions) {
    clientOptions.replaysSessionSampleRate = 0;
    clientOptions.replaysOnErrorSampleRate = 0;
  }
  if (existing) void existing.stop({ flush: false });
}

subscribeTelemetryConsent(syncSentryReplayConsent);

// Hook into App Router navigation transitions so client-side route
// changes show up as proper spans in Sentry tracing.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
