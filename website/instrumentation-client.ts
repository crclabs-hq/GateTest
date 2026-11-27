// Sentry browser-runtime init for gatetest.io.
//
// Replaces the older sentry.client.config.ts pattern (per
// docs.sentry.io/platforms/javascript/guides/nextjs/). Loaded
// automatically by Next.js when the app boots in the browser.
//
// Privacy contract (ePrivacy / PECR / GDPR; no consent mechanism exists yet):
// - sendDefaultPii is FALSE: no IP address, cookie or user identifier is
//   attached to a browser event.
// - Session Replay is OFF and its integration is not imported, so the replay
//   bundle is not shipped. Re-enabling it needs a consent gate first (KI 225,
//   tests/sentry-privacy.test.js fails until one exists).
// Error monitoring stays on as essential, scrubbed error reporting.

import * as Sentry from "@sentry/nextjs";
// Shared scrubber — see sentry.server.config.ts for full contract.
// Client-side captures can leak DOM-extracted data (form fields, URL
// query strings, localStorage), so the same redaction rules apply.
import { scrubEvent, scrubBreadcrumb } from "./app/lib/sentry-scrubber";

Sentry.init({
  dsn: process.env.NEXT_PUBLIC_SENTRY_DSN,

  // off-by-default: 2026-11-24 no consent mechanism; ePrivacy/PECR (docs/ops/FEATURE-SWITCHES.md)
  sendDefaultPii: false,

  // 100% in dev, 10% in prod: Sentry's recommended baseline.
  tracesSampleRate: process.env.NODE_ENV === "development" ? 1.0 : 0.1,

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

// Hook into App Router navigation transitions so client-side route
// changes show up as proper spans in Sentry tracing.
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
