/**
 * /admin/secrets — typed fetch helpers for the infra-secrets API.
 *
 * Coded against the backend contract (feat/admin-secrets-store). Every call
 * is same-origin with `credentials: "same-origin"` and `cache: "no-store"`.
 * Secret values only ever travel in a JSON request body (PUT) or a JSON
 * response body (reveal) — never in a URL, a header, or a log line. The
 * only thing interpolated into a path is the secret's NAME.
 */

type Tier = "required" | "important" | "optional" | "custom";
type SecretState = "set" | "missing" | "placeholder";
type SecretSource = "store" | "env" | "both" | "none";
type Liveness = "alive" | "dead" | "cannot-tell" | "unchecked";
/** Who answers at runtime instead of the stored value (lib/secrets/shadow.js detectShadow). */
type ShadowWinner = "app-env-file" | "process-env";
/** Is the stored value the one in the running process (lib/secrets/panel.js runningStateOf)? */
type RunningState = "live" | "pending_restart" | "shadowed" | "not_stored";

/** Where a row's live value comes from (lib/secrets/tallrig-source.js originOf). Fingerprints only. */
type SecretOrigin =
  | { kind: "tallrig"; fingerprint: string; live: boolean }
  | { kind: "local-override" | "env-file" | "process" | "none" };

export interface SecretItem {
  name: string;
  tier: Tier;
  why: string;
  state: SecretState;
  source: SecretSource;
  shadowed: boolean;
  shadowWinner?: ShadowWinner;
  /** Optional on the wire: a server older than 2026-10-16 does not send it, and the panel then says "cannot tell". */
  running?: RunningState;
  fingerprint?: string;
  updatedAt?: string;
  updatedBy?: string;
  liveness: Liveness;
  lastVerifiedAt?: string;
  reserved: boolean;
  /** Optional on the wire: a server older than GT-F.96 does not send it. */
  origin?: SecretOrigin;
}

interface ApplyState {
  lastAppliedAt: string | null;
  applied: boolean;
  reason?: string;
}

/** A reason in plain words (lib/secrets/reasons.js); `code` is kept so nothing is ever a bare code. */
interface PlainReason {
  code: string;
  title: string;
  fix: string;
  runbook?: string;
  detail?: string;
}

export type SourceState = "fresh" | "stale" | "never";

/** Tallrig, the source of truth: what the box's last pull recorded (lib/secrets/tallrig-source.js buildSource). Names, fingerprints, reasons — never a value. */
export interface TallrigSource {
  state: SourceState;
  reason: PlainReason | null;
  pulledAt: string | null;
  lastAttemptAt: string | null;
  tenant: string | null;
  counts: { live: number; unreadable: number; refused: number };
  keys: { name: string; fingerprint: string }[];
  /** With reason would_drop_keys: the names the stopped pull would have removed. */
  wouldDrop: string[];
  unreadable: { name: string; code: string; title: string; fix: string }[];
  refused: { name: string; code: string; title: string; fix: string }[];
  pullRequestedAt: string | null;
  editUrl: string | null;
  runbook: string;
}

export interface SecretsList {
  storeReady: boolean;
  storeError?: string;
  keyVersion: number | string | null;
  unitEnvPath: string;
  applyState: ApplyState;
  items: SecretItem[];
  /** Optional on the wire: a server older than GT-F.96 does not send it, and the panel then shows no Tallrig card. */
  source?: TallrigSource;
}

interface ApplyOutcome {
  applied: boolean;
  reason?: string;
  /** With reason "would_drop_keys": the names the env file holds that the store no longer has. */
  dropped?: string[];
}

export interface SetResult {
  ok: boolean;
  fingerprint: string;
  apply: ApplyOutcome;
  warnings?: string[];
}

export interface DeleteResult {
  ok: boolean;
  apply: ApplyOutcome;
}

interface VerifyResult {
  liveness: Liveness;
  checkedAt: string;
}

export interface ApplyResult {
  applied: boolean;
  reason?: string;
  path: string;
  count: number;
  /** With reason "would_drop_keys": the names a retry must list in `allowRemoving`. */
  dropped?: string[];
}

export interface AuditEntry {
  at: string;
  actor: string;
  action: string;
  name: string | null;
  ip: string | null;
  outcome: string;
}

/** Whether the hash chain over the WHOLE trail still verifies; brokenAt is 0-based, oldest first. */
export type AuditChain = { ok: true; count: number } | { ok: false; brokenAt?: number; reason?: string };

interface StepUpResult {
  ok: boolean;
  via?: "session" | "password" | "totp" | "recovery";
  freshUntil: string;
}

/** A non-2xx answer. `code` is the contract's error code when the body had one. */
export class SecretsApiError extends Error {
  readonly status: number;
  readonly code: string;
  /** The contract's `reason`, when the body carried one (pull_not_requested says why). */
  readonly reason?: string;
  constructor(status: number, code: string, reason?: string) {
    super(code);
    this.name = "SecretsApiError";
    this.status = status;
    this.code = code;
    this.reason = reason;
  }
}

const BASE = "/api/admin/secrets";
const STEP_UP = "/api/admin/step-up";

function secretPath(name: string): string {
  return `${BASE}/${encodeURIComponent(name)}`;
}

async function call<T>(path: string, init?: { method?: string; body?: unknown }): Promise<T> {
  let res: Response;
  try {
    res = await fetch(path, {
      method: init?.method ?? "GET",
      credentials: "same-origin",
      cache: "no-store",
      headers: init?.body === undefined ? undefined : { "content-type": "application/json" },
      body: init?.body === undefined ? undefined : JSON.stringify(init.body),
    });
  } catch {
    throw new SecretsApiError(0, "network");
  }
  let json: unknown = null;
  try {
    json = await res.json();
  } catch {
    json = null;
  }
  if (!res.ok) {
    const body = (json ?? {}) as { error?: unknown; code?: unknown; reason?: unknown };
    const code =
      typeof body.error === "string" ? body.error : typeof body.code === "string" ? body.code : `http_${res.status}`;
    throw new SecretsApiError(res.status, code, typeof body.reason === "string" ? body.reason : undefined);
  }
  return json as T;
}

export function listSecrets(): Promise<SecretsList> {
  return call<SecretsList>(BASE);
}

export function setSecret(name: string, value: string): Promise<SetResult> {
  return call<SetResult>(secretPath(name), { method: "PUT", body: { value } });
}

export function deleteSecret(name: string): Promise<DeleteResult> {
  return call<DeleteResult>(secretPath(name), { method: "DELETE" });
}

export function revealSecret(name: string): Promise<{ value: string }> {
  return call<{ value: string }>(`${secretPath(name)}/reveal`, { method: "POST" });
}

export function verifySecret(name: string): Promise<VerifyResult> {
  return call<VerifyResult>(`${secretPath(name)}/verify`, { method: "POST" });
}

/**
 * Re-render the env file. `allowRemoving` names the keys the owner confirmed
 * may leave the file (the answer to a `would_drop_keys` refusal); a plain
 * apply sends no body.
 */
export function applySecrets(allowRemoving?: readonly string[]): Promise<ApplyResult> {
  const body = allowRemoving && allowRemoving.length > 0 ? { allowRemoving: [...allowRemoving] } : undefined;
  return call<ApplyResult>(`${BASE}/apply`, { method: "POST", body });
}

/** Ask the box to pull Tallrig's secrets now. 202 is a request, not a result: re-read the listing to see the outcome. */
export function pullNow(allowDrop = false): Promise<{ ok: boolean; requested: boolean; requestedAt: string }> {
  return call<{ ok: boolean; requested: boolean; requestedAt: string }>(`${BASE}/pull`, {
    method: "POST",
    body: allowDrop ? { allowDrop: true } : undefined,
  });
}

/** `name` narrows the trail to one secret's own actions (the per-row trail). */
export function listAudit(limit = 50, name?: string): Promise<{ entries: AuditEntry[]; chain?: AuditChain }> {
  const n = Math.max(1, Math.min(50, Math.floor(limit)));
  return call<{ entries: AuditEntry[]; chain?: AuditChain }>(`${BASE}/audit?limit=${n}${name ? `&name=${encodeURIComponent(name)}` : ""}`);
}

/** One kept previous version of a secret: metadata only, never a value. */
export interface HistoryVersion {
  id: number;
  fingerprint: string;
  replacedAt: string;
  replacedBy: string | null;
  /** False when the master key that sealed it is no longer loaded (run secrets-history-rekey). */
  restorable: boolean;
}

export function listHistory(name: string): Promise<{ versions: HistoryVersion[] }> {
  return call<{ versions: HistoryVersion[] }>(`${secretPath(name)}/history`);
}

export function restoreVersion(name: string, id: number): Promise<SetResult> {
  return call<SetResult>(`${secretPath(name)}/history`, { method: "POST", body: { id } });
}

/**
 * Confirm it is you. Send the admin password, or an authenticator / recovery
 * `code`, or neither: a sign-in under 15 minutes old needs no credential.
 */
export function stepUp(proof: string | { password?: string; code?: string } = {}): Promise<StepUpResult> {
  // A bare string is the admin password (the original signature).
  return call<StepUpResult>(STEP_UP, { method: "POST", body: typeof proof === "string" ? { password: proof } : proof });
}
