"use client";

// App Router global error boundary — catches errors in the root
// layout AND any React render error that escapes a more-specific
// error boundary. Without this file, a render error in the root
// layout produces a default Next.js error page with no stack-trace
// reporting; with it, every such error reaches Sentry.
//
// The root layout (and its stylesheet) is what failed, so this page styles itself with system colour
// keywords, which need no token file. The user sees a digest id, never the message or the stack.

import * as Sentry from "@sentry/nextjs";
import { useEffect } from "react";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

export default function GlobalError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset?: () => void;
}) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  const ref = error.digest ? String(error.digest).slice(0, 24) : null;
  const subject = encodeURIComponent(ref ? `Error ${ref}` : "Error on gatetest.io");
  const button = { padding: "12px 24px", font: "inherit", cursor: "pointer", border: "1px solid currentColor", borderRadius: 8, background: "Canvas", color: "CanvasText", textDecoration: "none", whiteSpace: "nowrap" } as const;

  return (
    <html lang="en">
      <head>
        <meta name="viewport" content="width=device-width, initial-scale=1" />
        <title>Something went wrong — GateTest</title>
      </head>
      <body style={{ margin: 0, background: "Canvas", color: "CanvasText", font: "16px/1.5 system-ui, sans-serif" }}>
        <main role="alert" style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center", padding: 24, textAlign: "center" }}>
          <div style={{ maxWidth: 440 }}>
            <h1 style={{ fontSize: 24, margin: "0 0 8px" }}>Something went wrong</h1>
            <p style={{ margin: "0 0 8px" }}>The site hit a problem on our side. Trying again usually fixes it.</p>
            {ref ? <p style={{ margin: "0 0 24px", fontSize: 14 }}>Reference: <code>{ref}</code></p> : <div style={{ height: 24 }} />}
            <div style={{ display: "flex", gap: 12, justifyContent: "center", flexWrap: "wrap" }}>
              {reset ? <button type="button" onClick={() => reset()} style={button}>Try again</button> : null}
              {/* A full page load on purpose: the router and layout are what failed. */}
              {/* eslint-disable-next-line @next/next/no-html-link-for-pages */}
              <a href="/" style={button}>Back to home</a>
              <a href="/playground" style={button}>Run a free scan</a>
              <a href="/status" style={button}>System status</a>
            </div>
            <p style={{ marginTop: 32, fontSize: 14 }}>
              Still stuck? Email <a href={`mailto:${SUPPORT_EMAIL}?subject=${subject}`} style={{ color: "LinkText" }}>{SUPPORT_EMAIL}</a>
              {ref ? " and quote the reference." : "."}
            </p>
          </div>
        </main>
      </body>
    </html>
  );
}
