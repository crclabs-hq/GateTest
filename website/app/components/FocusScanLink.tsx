"use client";

import type { ReactNode } from "react";

/** The id of the scan input every /web and /wp page carries (UrlScanFlow). */
export const SCAN_INPUT_ID = "url-scan-input";

/**
 * The "Scan my site" button at the foot of a landing page. It used to link to
 * `#top`, which does not exist, so pressing it did nothing. It now scrolls to
 * the scan input and focuses it.
 */
export function FocusScanLink({ className, children }: { className?: string; children: ReactNode }) {
  function go(e: React.MouseEvent<HTMLAnchorElement>) {
    const input = document.getElementById(SCAN_INPUT_ID);
    if (!input) return; // no input on the page: let the hash navigation proceed
    e.preventDefault();
    input.scrollIntoView({ behavior: "smooth", block: "center" });
    input.focus({ preventScroll: true });
  }
  return <a href={`#${SCAN_INPUT_ID}`} onClick={go} className={className}>{children}</a>;
}
