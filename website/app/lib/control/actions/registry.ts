/**
 * The one action registry (ADR-015 sections 2.4, 6.1, 6.4). One file per pillar
 * under this directory so parallel packages never edit the same file; this file
 * only composes them and judges the result. The mechanical checks do NOT catch
 * an action declared with an empty effects list that in fact has an effect:
 * only review and the ADR 6.4 table catch that.
 */

import { EFFECTS, stepUpFollows, type ActionSpec, type Effect } from "../contracts";
import { sessionRevoke } from "./session";
import { scanTriage } from "./scans-triage";
import { queuePause } from "./queue-pause";
import { launchSeoSubmit } from "./launch";
import { communityDraft, communityMark, communityReplied } from "./community";
import { communityQueryEdit } from "./community-queries";

export const ACTIONS: ReadonlyArray<ActionSpec<unknown, unknown>> = [
  sessionRevoke,
  scanTriage,
  queuePause,
  launchSeoSubmit,
  communityMark,
  communityReplied,
  communityDraft,
  communityQueryEdit,
];

export function findAction(
  name: string,
  registry: ReadonlyArray<ActionSpec<unknown, unknown>> = ACTIONS,
): ActionSpec<unknown, unknown> | undefined {
  return registry.find((a) => a.name === name);
}

const NAME = /^[a-z][a-z-]*\.[a-z][a-z-]*$/;

/**
 * Every way a registry can be wrong, as sentences; empty means sound. The
 * registry test and the executor tests call this, so a planted fault is
 * judged by the same function that judges the real list.
 */
export function registryProblems(registry: ReadonlyArray<ActionSpec<unknown, unknown>>): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const a of registry) {
    if (!NAME.test(String(a.name))) out.push(`${a.name}: name must be pillar.verb`);
    if (seen.has(a.name)) out.push(`${a.name}: registered twice`);
    seen.add(a.name);
    if (!Array.isArray(a.effects)) { out.push(`${a.name}: effects is missing`); continue; }
    for (const e of a.effects as ReadonlyArray<Effect>) {
      if (!EFFECTS.includes(e)) out.push(`${a.name}: unknown effect ${String(e)}`);
    }
    if (a.stepUp !== stepUpFollows(a.effects)) {
      out.push(`${a.name}: stepUp is ${a.stepUp} but its effects (${a.effects.join(", ") || "none"}) require ${stepUpFollows(a.effects)}`);
    }
    if (a.status !== "declared" && a.rowExpectation !== "checked" && a.rowExpectation !== "not-applicable") {
      out.push(`${a.name}: rowExpectation is missing (declare "checked" and build the guarded statement with expectRows, or "not-applicable")`);
    }
    if (typeof a.blastRadius !== "function") out.push(`${a.name}: blastRadius is missing`);
    if (a.role !== "viewer" && a.role !== "operator" && a.role !== "owner") out.push(`${a.name}: invalid role`);
    if (a.role === "viewer") out.push(`${a.name}: an action needs at least operator`);
  }
  return out;
}
