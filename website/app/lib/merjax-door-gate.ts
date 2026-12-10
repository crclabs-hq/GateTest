/**
 * What the request door's worker read adds to runScan (ADR-010, GT-F.116).
 *   - gateDoorMerjax: only a repository the host itself calls public is scanned, at its head. Anything else is not
 *     checked (private or empty) or retried (the host is busy), never a pass.
 *   - freeSuiteReadOptions: a free-suite row reads the same files, under the same cap, as /playground.
 */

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
