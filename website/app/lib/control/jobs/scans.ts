/**
 * Job handlers owned by the scans pillar (ADR-015 8.1). One function per job kind,
 * registered here and nowhere else, so packages that add job kinds never edit
 * the same file. A handler must be idempotent: a job whose worker died runs again.
 * `scan_triage` (A23) reads one stored scan and writes only its own result.
 */

import { TRIAGE_KIND } from "../scan-entity-shared";
import { scanTriageHandler } from "./scans-triage";
import type { JobHandler } from "./registry";

export const handlers: Record<string, JobHandler> = {
  [TRIAGE_KIND]: scanTriageHandler,
};
