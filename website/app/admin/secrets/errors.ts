/**
 * Shared error plumbing for the secrets panel and its dialogs.
 */

import { SecretsApiError } from "./api";
import { errorCopy } from "./logic";
import { reasonLine } from "../../lib/secrets/reasons";

/** Runs a call, asking for step-up and retrying once on step_up_required. */
export type Guarded = <T>(fn: () => Promise<T>) => Promise<T>;

/** Plain-language copy for any error a panel call can throw. */
export function messageFor(err: unknown): string {
  if (err instanceof SecretsApiError) {
    // A store that is down names its real cause (database, key, audit), not "the master key".
    if (err.code === "store_unavailable" && err.reason) return reasonLine(err.reason);
    // A refused retry right after a successful confirmation names why, in words.
    if (err.code === "step_up_required" && (err as { afterStepUp?: boolean }).afterStepUp) {
      return errorCopy(err.reason === "expired" ? "step_up_expired" : "step_up_not_carried");
    }
    return errorCopy(err.code, err.status);
  }
  return errorCopy("network");
}
