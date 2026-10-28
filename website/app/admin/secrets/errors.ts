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
    // "Pull now" could not ask the box: say why, in words (never a bare code).
    if (err.code === "pull_not_requested") return `The pull was not requested. ${reasonLine(err.reason, "pull")}`;
    // A store that is down names its real cause (database, key, audit), not "the master key".
    if (err.code === "store_unavailable" && err.reason) return reasonLine(err.reason);
    return errorCopy(err.code, err.status);
  }
  return errorCopy("network");
}
