"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { useState, useSyncExternalStore } from "react";
import {
  declineTelemetryConsent,
  grantTelemetryConsent,
  hasRecordedConsentChoice,
  subscribeTelemetryConsent,
} from "../lib/telemetry-consent";

const subscribeBanner = (onStoreChange: () => void) => subscribeTelemetryConsent(onStoreChange);
const getClientNeedsChoice = () => !hasRecordedConsentChoice();
const getServerNeedsChoice = () => false;

export function ConsentBanner() {
  const pathname = usePathname();
  const [dismissed, setDismissed] = useState(false);
  const needsChoice = useSyncExternalStore(subscribeBanner, getClientNeedsChoice, getServerNeedsChoice);

  if (dismissed || !needsChoice || (pathname && (pathname === "/admin" || pathname.startsWith("/admin/")))) {
    return null;
  }

  const choose = (accept: boolean) => {
    if (accept) grantTelemetryConsent();
    else declineTelemetryConsent();
    setDismissed(true);
  };

  return (
    <div
      role="region"
      aria-labelledby="consent-banner-title"
      data-consent-banner
      className="fixed inset-x-3 bottom-[calc(4.5rem+env(safe-area-inset-bottom))] z-40 rounded-xl border border-border-strong bg-surface-solid p-4 shadow-lg sm:inset-x-auto sm:bottom-6 sm:left-6 sm:max-w-lg"
    >
      <div className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between sm:gap-4">
        <div className="min-w-0 space-y-1">
          <p id="consent-banner-title" className="text-sm font-semibold text-foreground">
            Optional session replay
          </p>
          <p className="text-xs leading-relaxed text-foreground-secondary">
            Essential scrubbed error monitoring stays on without cookies or personal data. Opt in to enable masked
            Sentry Session Replay for UI diagnostics (all text masked, media blocked).{" "}
            <Link
              href="/legal/cookies"
              className="underline text-accent-light hover:text-foreground transition-colors motion-reduce:transition-none"
            >
              Cookie Policy
            </Link>
          </p>
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button
            type="button"
            onClick={() => choose(false)}
            className="inline-flex min-h-11 items-center justify-center rounded-full border border-border-strong bg-surface px-4 py-2 text-xs font-semibold text-foreground hover:border-accent-light transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-light"
          >
            Decline
          </button>
          <button
            type="button"
            onClick={() => choose(true)}
            className="inline-flex min-h-11 items-center justify-center rounded-full bg-brand px-4 py-2 text-xs font-semibold text-foreground hover:bg-accent transition-colors motion-reduce:transition-none focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent-light"
          >
            Accept
          </button>
        </div>
      </div>
    </div>
  );
}
