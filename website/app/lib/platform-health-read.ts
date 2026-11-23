/**
 * The ONE reader of the platform's health verdict (Doctrine #4).
 *
 * `/api/platform-status` and `/api/status` both answer `healthy` / `healthReasons` /
 * `healthNotes`. They used to answer them differently: platform-status derived the verdict
 * (required deep checks + backups, `computePlatformHealth`), while `/api/status` reported
 * `healthy` as "the environment variables are set" (2026-11-22: `healthy: true` there while
 * platform-status said `deep_ai_not_ok` and the AI check said down). Both routes now call
 * this, so one verdict has one reader, one cache (the required-checks cache, 30 s) and no
 * extra provider call: the AI reading is the last recorded call, never a live one.
 *
 * Nothing here throws: a reading that cannot be made is "cannot tell", which is never healthy.
 */

import * as backupStatus from "@/app/lib/backup-status";
import * as selfScanStore from "@/app/lib/control/stores/self-scan";
import * as platformHealth from "@/app/lib/platform-health";
import { getRequiredCheckResults, composeHealth, type Verdict } from "@/app/lib/health-deep";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const selfScanStatus = require("@/app/lib/self-scan-status");

const SELF_SCAN_READ_MS = 2000;

export interface PlatformHealthReading {
  verdict: Verdict | null;
  backups: { status?: string; [key: string]: unknown };
  selfScan: { status?: string; [key: string]: unknown };
  healthy: boolean;
  healthReasons: string[];
  healthNotes: string[];
}

export async function readPlatformHealth(input: { sql: unknown; commit: string; builtAt: string | null; browser?: { state?: string } | null }): Promise<PlatformHealthReading> {
  let verdict: Verdict | null = null;
  try {
    verdict = composeHealth(await getRequiredCheckResults());
  } catch {
    verdict = null;
  }
  const backups = backupStatus.readBackupStatus();
  // When the self-scan was last published, and for which commit (current / stale / not_checked).
  // Informational only (a note, never a reason); a slow or failed read is not_checked.
  let selfScan;
  try {
    const latest = await Promise.race([
      selfScanStatus.getLatestStatusDurable({ store: selfScanStore, sql: input.sql }),
      new Promise((_, reject) => setTimeout(() => reject(new Error("self-scan read timed out")), SELF_SCAN_READ_MS)),
    ]);
    selfScan = selfScanStatus.describePublication({ latest, deployedCommit: input.commit });
  } catch {
    selfScan = { status: "not_checked", reason: "not checked: the self-scan read failed" };
  }
  const { healthy, healthReasons, healthNotes } = platformHealth.computePlatformHealth({ verdict, backups, selfScan, builtAt: input.builtAt, browser: input.browser });
  return { verdict, backups, selfScan, healthy, healthReasons, healthNotes };
}
