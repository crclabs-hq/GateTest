"use client";

/**
 * Step-up for the destructive actions outside the secrets panel (API keys,
 * platform registry, GitHub profiles, ops devices). The ONE mechanism the
 * secrets panel uses: the same dialog, the same POST /api/admin/step-up, the
 * same `gt_admin_fresh` cookie.
 *
 *   const { fetchStep, dialog } = useAdminStepUp("revoke an API key");
 *   const res = await fetchStep("/api/admin/keys?revoke=x", { method: "POST" });
 *   ...render {dialog} once in the component's JSX.
 *
 * A guarded call that gets 403 step_up_required opens the dialog, retries once
 * after the proof, and returns the original refusal if the admin cancels.
 */

import { useCallback, type ReactNode } from "react";
import { StepUpDialog } from "./secrets/StepUpDialog";
import { useStepUp } from "./secrets/useStepUp";
import "./secrets/secrets.css";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fetchWithStepUp } = require("./step-up-fetch.js") as {
  fetchWithStepUp: (
    guarded: <T>(fn: () => Promise<T>) => Promise<T>,
    fetchImpl: typeof fetch,
    input: RequestInfo | URL,
    init?: RequestInit,
  ) => Promise<Response>;
};

export function useAdminStepUp(purpose: string): {
  fetchStep: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>;
  dialog: ReactNode;
} {
  const step = useStepUp();
  const { guarded } = step;
  const fetchStep = useCallback(
    (input: RequestInfo | URL, init?: RequestInit) => fetchWithStepUp(guarded, (i, o) => fetch(i, o), input, init),
    [guarded],
  );
  const dialog = step.open ? (
    <StepUpDialog purpose={purpose} onClose={() => step.finish(false)} onSuccess={() => step.finish(true)} />
  ) : null;
  return { fetchStep, dialog };
}
