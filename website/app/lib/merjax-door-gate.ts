/** The request door's worker read (ADR-010, GT-F.116): gateDoorMerjax scans only a repo the host calls public, at its head
 *  (private/empty: not checked; host busy: retried; never a pass); freeSuiteReadOptions reads /playground's files and cap. */

import { gatePublicMerjaxRepo } from "./gluecron-client"; // retired-ok: compatibility identifier
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { FREE_SUITE_MAX_FILES, isFreeSuiteSource } = require("./free-suite") as { FREE_SUITE_MAX_FILES: number; isFreeSuiteSource: (p: string) => boolean };

export type DoorGate = { ref: string } | { refusal: { error: string; notChecked?: true; notCheckedReason?: string } };

export async function gateDoorMerjax(owner: string, repo: string): Promise<DoorGate> {
  const gate = await gatePublicMerjaxRepo(owner, repo);
  if (gate.state === "public") return { ref: gate.ref };
  const error = `Cannot read ${owner}/${repo} anonymously (${gate.state}); not checked`;
  return { refusal: gate.state === "busy" ? { error } : { error, notChecked: true, notCheckedReason: `git-host:merjax-${gate.state}` } };
}

export function freeSuiteReadOptions(): { maxFiles: number; filter: (p: string) => boolean } {
  return { maxFiles: FREE_SUITE_MAX_FILES, filter: isFreeSuiteSource };
}
