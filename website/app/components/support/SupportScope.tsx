"use client";

/**
 * What the /support header says the assistant does — by the mode the chat
 * reports (GET /api/chat `{ enabled }`, then each reply's own mode, shared
 * through useSupportMode), so the page never claims account answers while
 * the privacy gate has them switched off. The words are the one definition
 * in lib/support/client.js (pageScope); until the mode is known the line is
 * the one true in both states.
 */

import { useSupportMode } from "./useSupportChat";

// CommonJS interop — the copy is plain data the unit tests read.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const client = require("@/app/lib/support/client") as { pageScope(mode: string): string };

export function SupportScope({ className }: { className?: string }) {
  const mode = useSupportMode();
  return <p className={className} data-testid="support-scope" data-mode={mode}>{client.pageScope(mode)}</p>;
}
