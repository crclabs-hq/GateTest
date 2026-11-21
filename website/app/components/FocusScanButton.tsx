"use client";

import type { ReactNode } from "react";

/**
 * The closing call to action on /web and /wp. It used to link to `#top`, an
 * anchor that exists nowhere, so the click did nothing. It now scrolls to the
 * scan form and puts the cursor in its URL box (`id="url-scan-input"`,
 * UrlScanFlow.tsx); without JavaScript the href still jumps to the field.
 */
export default function FocusScanButton({ className, children }: { className?: string; children: ReactNode }) {
  return (
    <a
      href="#url-scan-input"
      className={className}
      onClick={(e) => {
        const input = document.getElementById("url-scan-input");
        if (!input) return;
        e.preventDefault();
        input.scrollIntoView({ behavior: "smooth", block: "center" });
        (input as HTMLInputElement).focus({ preventScroll: true });
      }}
    >
      {children}
    </a>
  );
}
