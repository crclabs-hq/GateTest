/**
 * The step-up grant interface the action executor consumes (ADR-008 section 2.4).
 * Type only: the implementation lives in stepup/index.ts (another work package).
 * A grant is single-use and bound to (session, action, sha256(input)).
 */
export type ConsumeStepUpGrant = (
  sessionId: string,
  action: string,
  inputSha256: string,
) => Promise<{ ok: boolean; reason?: string }>;
