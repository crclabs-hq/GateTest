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
import { createReplayConsentSync, getConsent, subscribeTelemetryConsent } from "./app/lib/telemetry-consent";

const SENTRY_DSN = process.env.NEXT_PUBLIC_SENTRY_DSN?.trim() || "";
const REPLAY_POLICY = { requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 } as const;

Sentry.init({
  dsn: SENTRY_DSN || undefined,

  // off-by-default: 2026-11-24 ePrivacy/PECR fail-closed PII posture (docs/ops/FEATURE-SWITCHES.md)
  sendDefaultPii: false,

  // 100% in dev, 10% in prod: Sentry's recommended baseline.
  tracesSampleRate: process.env.NODE_ENV === "development" ? 1.0 : 0.1,

  replaysSessionSampleRate: 0,
  replaysOnErrorSampleRate: 0,
  integrations: [],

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

const syncSentryReplayConsent = createReplayConsentSync({
  dsn: SENTRY_DSN,
  policy: REPLAY_POLICY,
  sentry: Sentry,
});

syncSentryReplayConsent(getConsent());
subscribeTelemetryConsent(syncSentryReplayConsent);

// Hook into App Router navigation transitions so client-side route
// changes show up as proper spans in Sentry tracing.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
