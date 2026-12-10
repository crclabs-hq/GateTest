/**
 * Browser-safe fail-closed telemetry consent state (GT-F.280, KI 225).
 * Mirrors src/core/sentry-consent-gate.js without Node-only imports.
 */
export const TELEMETRY_CONSENT_STORAGE_KEY = "gatetest-telemetry-consent-v1";
export const TELEMETRY_CONSENT_VERSION = "1.0";
export const TELEMETRY_CONSENT_TTL_MS = 180 * 24 * 60 * 60 * 1000;
export const TELEMETRY_CONSENT_EVENT = "gatetest:telemetry-consent-change";

export type ConsentScope = "replay" | "pii";
export type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export interface TelemetryConsentRecord {
  status: "granted" | "denied"; sessionReplay: boolean; sendDefaultPii: false;
  consentVersion: string; grantedAt: number | null; expiresAt: number;
  withdrawn?: boolean; withdrawnAt?: number | null;
}
export interface TelemetryConsentPolicyOptions {
  requiredVersion?: string; nowMs?: number | string; requireExpiry?: boolean; maxAgeMs?: number;
  allowPiiOptIn?: boolean; replaysSessionSampleRate?: number; replaysOnErrorSampleRate?: number;
}
export interface TelemetryConsentDecision {
  status: "GRANTED" | "DENIED"; replayEnabled: boolean; sendDefaultPii: boolean; reason: string;
  consentVersion: string | null; requiredVersion: string; evaluatedAt: number;
}
export interface SentryReplayOptions {
  consentStatus: "GRANTED" | "DENIED"; replayEnabled: boolean; replaysSessionSampleRate: number;
  replaysOnErrorSampleRate: number; sendDefaultPii: boolean; maskAllText: true; blockAllMedia: true; reason: string;
}
export interface ConsentMutationOptions { storage?: StorageLike | null; nowMs?: number; ttlMs?: number; }
export interface ReplayIntegrationHandle {
  start(): void; startBuffering?: () => void; getRecordingMode?: () => string | undefined;
  stop(options?: { flush?: boolean }): Promise<void> | void;
}
export interface SentryReplayClientLike {
  getDsn?: () => unknown;
  getOptions?: () => { enabled?: boolean; replaysSessionSampleRate?: number; replaysOnErrorSampleRate?: number };
}
export interface SentryReplayRuntime<TReplay extends ReplayIntegrationHandle = ReplayIntegrationHandle> {
  getClient(): SentryReplayClientLike | undefined; getReplay(): TReplay | undefined;
  addIntegration(integration: TReplay): void; replayIntegration(options: { maskAllText: true; blockAllMedia: true }): TReplay;
  isEnabled?: () => boolean;
}
export interface ReplayConsentSyncConfig<TReplay extends ReplayIntegrationHandle = ReplayIntegrationHandle> {
  dsn?: string | null; policy?: TelemetryConsentPolicyOptions; sentry: SentryReplayRuntime<TReplay>;
  storage?: StorageLike | null; initialReplayIntegration?: TReplay | null; random?: () => number;
}

const inMemoryDeniedByStorage = new WeakMap<StorageLike, TelemetryConsentRecord>();
const isPlainRecord = (v: unknown): v is Record<string, unknown> => Boolean(v && typeof v === "object" && !Array.isArray(v));

const parseTimestampMs = (v: unknown): number | null =>
  typeof v === "number" ? (Number.isFinite(v) ? v : null)
    : (typeof v === "string" && v.trim() && Number.isFinite(Date.parse(v)) ? Date.parse(v) : null);

const clampRate = (v: unknown, fb: number): number =>
  typeof v === "number" && Number.isFinite(v) ? (v <= 0 ? 0 : Math.min(1, v)) : fb;

const makeDenied = (reason: string, consentVersion: unknown, requiredVersion: string, evaluatedAt: number): TelemetryConsentDecision => ({
  status: "DENIED", replayEnabled: false, sendDefaultPii: false, reason,
  consentVersion: typeof consentVersion === "string" ? consentVersion : null, requiredVersion, evaluatedAt,
});

export function evaluateTelemetryConsent(consentRecord: unknown, options?: TelemetryConsentPolicyOptions): TelemetryConsentDecision {
  const opts = options && typeof options === "object" ? options : {};
  const requiredVersion = typeof opts.requiredVersion === "string" && opts.requiredVersion ? opts.requiredVersion : TELEMETRY_CONSENT_VERSION;
  const nowMs = parseTimestampMs(opts.nowMs) ?? Date.now();
  if (!consentRecord || typeof consentRecord !== "object" || Array.isArray(consentRecord)) {
    return makeDenied("MISSING_OR_MALFORMED_CONSENT", null, requiredVersion, nowMs);
  }
  const rec = consentRecord as Record<string, unknown>;
  const version = typeof rec.consentVersion === "string" ? rec.consentVersion : null;
  if (rec.withdrawn === true || rec.revoked === true || rec.withdrawnAt != null) return makeDenied("CONSENT_WITHDRAWN", version, requiredVersion, nowMs);
  if (rec.status !== undefined && rec.status !== "granted") return makeDenied("CONSENT_STATUS_DENIED", version, requiredVersion, nowMs);
  if (version !== requiredVersion) return makeDenied("CONSENT_VERSION_MISMATCH", version, requiredVersion, nowMs);
  if (rec.expiresAt != null) {
    const expMs = parseTimestampMs(rec.expiresAt);
    if (expMs === null) return makeDenied("MALFORMED_EXPIRY", version, requiredVersion, nowMs);
    if (expMs <= nowMs) return makeDenied("CONSENT_EXPIRED", version, requiredVersion, nowMs);
  } else if (opts.requireExpiry === true) {
    return makeDenied("MISSING_EXPIRY", version, requiredVersion, nowMs);
  }
  if (opts.maxAgeMs != null) {
    if (typeof opts.maxAgeMs !== "number" || !Number.isFinite(opts.maxAgeMs) || opts.maxAgeMs <= 0) return makeDenied("MALFORMED_POLICY", version, requiredVersion, nowMs);
    if (rec.grantedAt == null) return makeDenied("MISSING_TIMESTAMP", version, requiredVersion, nowMs);
  }
  if (rec.grantedAt != null) {
    const grantedMs = parseTimestampMs(rec.grantedAt);
    if (grantedMs === null) return makeDenied("MALFORMED_TIMESTAMP", version, requiredVersion, nowMs);
    if (opts.maxAgeMs != null && nowMs - grantedMs > opts.maxAgeMs) return makeDenied("CONSENT_EXPIRED", version, requiredVersion, nowMs);
  }
  const replayEnabled = rec.sessionReplay === true;
  const sendDefaultPii = opts.allowPiiOptIn === true && rec.sendDefaultPii === true;
  if (!replayEnabled && !sendDefaultPii) return makeDenied("NO_EXPLICIT_OPT_IN", version, requiredVersion, nowMs);
  return { status: "GRANTED", replayEnabled, sendDefaultPii, reason: "EXPLICIT_OPT_IN", consentVersion: version, requiredVersion, evaluatedAt: nowMs };
}

export function buildSentryReplayOptions(consentRecord: unknown, options?: TelemetryConsentPolicyOptions): SentryReplayOptions {
  const opts = options && typeof options === "object" ? options : {};
  const d = evaluateTelemetryConsent(consentRecord, opts);
  return {
    consentStatus: d.status, replayEnabled: d.replayEnabled,
    replaysSessionSampleRate: d.replayEnabled ? clampRate(opts.replaysSessionSampleRate, 0.1) : 0,
    replaysOnErrorSampleRate: d.replayEnabled ? clampRate(opts.replaysOnErrorSampleRate, 1.0) : 0,
    sendDefaultPii: d.sendDefaultPii, maskAllText: true, blockAllMedia: true, reason: d.reason,
  };
}

function resolveStorage(explicit?: StorageLike | null): StorageLike | null {
  if (explicit !== undefined) return explicit;
  if (typeof window === "undefined") return null;
  try { return window.localStorage; } catch { return null; }
}
const tryRemoveStoredConsent = (store: StorageLike): boolean => {
  try { store.removeItem(TELEMETRY_CONSENT_STORAGE_KEY); return true; } catch { return false; }
};

export function getConsent(storage?: StorageLike | null): Record<string, unknown> | null {
  const store = resolveStorage(storage);
  if (!store) return null;
  const deniedOverride = inMemoryDeniedByStorage.get(store);
  if (deniedOverride) return { ...deniedOverride };
  try {
    const raw = store.getItem(TELEMETRY_CONSENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed: unknown = JSON.parse(raw);
    return isPlainRecord(parsed) ? parsed : null;
  } catch { return null; }
}
export const hasConsent = (scope: ConsentScope = "replay", storage?: StorageLike | null, options?: TelemetryConsentPolicyOptions): boolean => {
  const d = evaluateTelemetryConsent(getConsent(storage), options);
  return d.status === "GRANTED" && (scope === "pii" ? d.sendDefaultPii : d.replayEnabled);
};
export function hasRecordedConsentChoice(storage?: StorageLike | null, nowMs?: number): boolean {
  const rec = getConsent(storage);
  if (!rec || rec.consentVersion !== TELEMETRY_CONSENT_VERSION) return false;
  const now = parseTimestampMs(nowMs) ?? Date.now(), expMs = parseTimestampMs(rec.expiresAt);
  if (expMs === null || expMs <= now) return false;
  if (rec.status === "granted") return evaluateTelemetryConsent(rec, { nowMs: now, requireExpiry: true }).status === "GRANTED";
  return rec.status === "denied" || rec.withdrawn === true;
}

function writeConsent(mode: "grant" | "decline" | "revoke", options?: ConsentMutationOptions): TelemetryConsentRecord {
  const now = parseTimestampMs(options?.nowMs) ?? Date.now();
  const ttl = typeof options?.ttlMs === "number" && Number.isFinite(options.ttlMs) && options.ttlMs > 0 ? options.ttlMs : TELEMETRY_CONSENT_TTL_MS;
  const record: TelemetryConsentRecord = {
    status: mode === "grant" ? "granted" : "denied", sessionReplay: mode === "grant", sendDefaultPii: false,
    consentVersion: TELEMETRY_CONSENT_VERSION, grantedAt: mode === "grant" ? now : null, expiresAt: now + ttl,
    ...(mode === "revoke" ? { withdrawn: true, withdrawnAt: now } : {}),
  };
  const store = resolveStorage(options?.storage);
  let persisted = false;
  if (store) {
    try { store.setItem(TELEMETRY_CONSENT_STORAGE_KEY, JSON.stringify(record)); persisted = true; inMemoryDeniedByStorage.delete(store); }
    catch { persisted = false; if (mode !== "grant") { inMemoryDeniedByStorage.set(store, record); tryRemoveStoredConsent(store); } }
  }
  if (mode === "grant" && !persisted) {
    return { status: "denied", sessionReplay: false, sendDefaultPii: false, consentVersion: TELEMETRY_CONSENT_VERSION, grantedAt: null, expiresAt: now + ttl };
  }
  if ((persisted || record.status !== "granted") && typeof window !== "undefined" && typeof window.dispatchEvent === "function") {
    window.dispatchEvent(new CustomEvent(TELEMETRY_CONSENT_EVENT, { detail: record }));
  }
  return record;
}
export const grantTelemetryConsent = (options?: ConsentMutationOptions): TelemetryConsentRecord => writeConsent("grant", options);
export const declineTelemetryConsent = (options?: ConsentMutationOptions): TelemetryConsentRecord => writeConsent("decline", options);
export const revokeTelemetryConsent = (options?: ConsentMutationOptions): TelemetryConsentRecord => writeConsent("revoke", options);

function resolveCustomConsentEventRecord(event: Event, stored: Record<string, unknown> | null): Record<string, unknown> | null {
  const detail = "detail" in event ? (event as CustomEvent<unknown>).detail : undefined;
  if (detail === undefined) return stored;
  if (!isPlainRecord(detail)) return null;
  if (detail.status !== "granted" || detail.withdrawn === true || detail.revoked === true || detail.withdrawnAt != null || detail.sessionReplay !== true) return detail;
  if (evaluateTelemetryConsent(detail, { requireExpiry: true }).status !== "GRANTED") return null;
  return evaluateTelemetryConsent(stored, { requireExpiry: true }).status === "GRANTED" ? stored : null;
}
export function subscribeTelemetryConsent(listener: (record: Record<string, unknown> | null) => void): () => void {
  if (typeof window === "undefined") return () => undefined;
  const onCustom = (event: Event) => listener(resolveCustomConsentEventRecord(event, getConsent()));
  const onStorage = (event: StorageEvent) => { if (event.key === null || event.key === TELEMETRY_CONSENT_STORAGE_KEY) listener(getConsent()); };
  window.addEventListener(TELEMETRY_CONSENT_EVENT, onCustom);
  window.addEventListener("storage", onStorage);
  return () => { window.removeEventListener(TELEMETRY_CONSENT_EVENT, onCustom); window.removeEventListener("storage", onStorage); };
}

export function createReplayConsentSync<TReplay extends ReplayIntegrationHandle = ReplayIntegrationHandle>(config: ReplayConsentSyncConfig<TReplay>): (record: unknown) => void {
  const configuredDsn = typeof config.dsn === "string" ? config.dsn.trim() : "";
  const policy = config.policy ?? { requireExpiry: true, replaysSessionSampleRate: 0.1, replaysOnErrorSampleRate: 1.0 };
  const random = typeof config.random === "function" ? config.random : Math.random;
  let replayIntegrationInstance: TReplay | null = config.initialReplayIntegration ?? null;
  return function syncSentryReplayConsent(record: unknown): void {
    const eventOpts = buildSentryReplayOptions(record, policy), storedOpts = buildSentryReplayOptions(getConsent(config.storage), policy);
    const replayAllowed = eventOpts.replayEnabled && storedOpts.replayEnabled && hasConsent("replay", config.storage, policy);
    const client = config.sentry.getClient(), clientOptions = client?.getOptions?.();
    const existing = config.sentry.getReplay() ?? replayIntegrationInstance;
    if (!replayAllowed) {
      if (clientOptions) { clientOptions.replaysSessionSampleRate = 0; clientOptions.replaysOnErrorSampleRate = 0; }
      if (existing) void existing.stop({ flush: false });
      return;
    }
    const clientEnabled = Boolean(configuredDsn && client && client.getDsn?.() && clientOptions?.enabled !== false && (typeof config.sentry.isEnabled !== "function" || config.sentry.isEnabled()));
    if (!clientEnabled) return;
    if (clientOptions) { clientOptions.replaysSessionSampleRate = eventOpts.replaysSessionSampleRate; clientOptions.replaysOnErrorSampleRate = eventOpts.replaysOnErrorSampleRate; }
    if (existing) {
      if (existing.getRecordingMode?.()) return;
      if (eventOpts.replaysSessionSampleRate > 0 && random() < eventOpts.replaysSessionSampleRate) existing.start();
      else if (eventOpts.replaysOnErrorSampleRate > 0 && typeof existing.startBuffering === "function") existing.startBuffering();
      return;
    }
    replayIntegrationInstance = config.sentry.replayIntegration({ maskAllText: eventOpts.maskAllText, blockAllMedia: eventOpts.blockAllMedia });
    config.sentry.addIntegration(replayIntegrationInstance);
  };
}
