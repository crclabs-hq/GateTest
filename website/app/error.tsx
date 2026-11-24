"use client";

// Route-segment error boundary: a render or data error inside a page lands here instead of the
// browser's blank screen. The user sees a short digest id to quote, never the message or the stack.
// Reported to Sentry the same way global-error.tsx does (a no-op when no DSN is set).

import * as Sentry from "@sentry/nextjs";
import Link from "next/link";
import { useEffect } from "react";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

export default function RouteError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  const ref = error.digest ? String(error.digest).slice(0, 24) : null;
  const subject = encodeURIComponent(ref ? `Error ${ref}` : "Error on gatetest.io");

  return (
    <div className="min-h-screen flex items-center justify-center bg-background px-6">
      <div className="text-center max-w-md" role="alert">
        <h1 className="text-2xl font-bold mb-2">Something went wrong</h1>
        <p className="text-muted mb-2">
          This page hit a problem on our side. Trying again usually fixes it.
        </p>
        {ref ? (
          <p className="text-muted text-sm mb-8">
            Reference: <code>{ref}</code>
          </p>
        ) : (
          <div className="mb-8" />
        )}
        <div className="flex flex-col sm:flex-row sm:flex-wrap gap-3 justify-center">
          <button type="button" onClick={() => reset()} className="v2-btn v2-btn-primary px-6 py-3 text-sm whitespace-nowrap">
            Try again
          </button>
          <Link href="/" className="v2-btn px-6 py-3 text-sm whitespace-nowrap text-center">
            Back to home
          </Link>
          <Link href="/playground" className="v2-btn px-6 py-3 text-sm whitespace-nowrap text-center">
            Run a free scan
          </Link>
          <Link href="/status" className="v2-btn px-6 py-3 text-sm whitespace-nowrap text-center">
            System status
          </Link>
        </div>
        <p className="text-muted text-sm mt-8">
          Still stuck? Email{" "}
          <a className="underline text-accent" href={`mailto:${SUPPORT_EMAIL}?subject=${subject}`}>{SUPPORT_EMAIL}</a>
          {ref ? " and quote the reference." : "."}
        </p>
      </div>
    </div>
  );
}
