import { afterEach, describe, expect, it } from "bun:test";
import {
  buildSentryReplayOptions,
  declineTelemetryConsent,
  evaluateTelemetryConsent,
  getConsent,
  grantTelemetryConsent,
  hasConsent,
  hasRecordedConsentChoice,
  revokeTelemetryConsent,
  subscribeTelemetryConsent,
  TELEMETRY_CONSENT_EVENT,
  TELEMETRY_CONSENT_STORAGE_KEY,
  TELEMETRY_CONSENT_TTL_MS,
  TELEMETRY_CONSENT_VERSION,
  type StorageLike,
} from "../telemetry-consent";

const NOW_MS = Date.UTC(2026, 5, 1, 12, 0, 0);

function createMemoryStorage(initial?: Record<string, string>): StorageLike & { data: Map<string, string> } {
  const data = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    data,
    getItem(key: string): string | null {
      return data.has(key) ? (data.get(key) ?? null) : null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
    removeItem(key: string): void {
      data.delete(key);
    },
  };
}

function createThrowingStorage(errorMessage = "QuotaExceededError"): StorageLike {
  return {
    getItem(): string | null {
      throw new Error(errorMessage);
    },
    setItem(): void {
      throw new Error(errorMessage);
    },
    removeItem(): void {
      throw new Error(errorMessage);
    },
  };
}

type Listener = (event: unknown) => void;

interface MockWindow {
  localStorage: StorageLike;
  dispatched: Event[];
  addEventListener: (type: string, listener: Listener) => void;
  removeEventListener: (type: string, listener: Listener) => void;
  dispatchEvent: (event: Event) => boolean;
  emit: (type: string, event: unknown) => void;
}

const globalWithWindow = globalThis as unknown as { window?: unknown };
const hadOriginalWindow = "window" in globalWithWindow;
const originalWindow = globalWithWindow.window;

function installMockWindow(storage: StorageLike = createMemoryStorage()): MockWindow {
  const listeners = new Map<string, Set<Listener>>();
  const dispatched: Event[] = [];

  const mockWindow: MockWindow = {
    localStorage: storage,
    dispatched,
    addEventListener(type: string, listener: Listener): void {
      let set = listeners.get(type);
      if (!set) {
        set = new Set<Listener>();
        listeners.set(type, set);
      }
      set.add(listener);
    },
    removeEventListener(type: string, listener: Listener): void {
      listeners.get(type)?.delete(listener);
    },
    dispatchEvent(event: Event): boolean {
      dispatched.push(event);
      for (const listener of listeners.get(event.type) ?? []) {
        listener(event);
      }
      return true;
    },
    emit(type: string, event: unknown): void {
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
  };

  globalWithWindow.window = mockWindow;
  return mockWindow;
}

afterEach(() => {
  if (hadOriginalWindow) {
    globalWithWindow.window = originalWindow;
  } else {
    delete globalWithWindow.window;
  }
});

describe("telemetry-consent constants", () => {
  it("exports expected storage key, version, TTL, and event name", () => {
    expect(TELEMETRY_CONSENT_STORAGE_KEY).toBe("gatetest-telemetry-consent-v1");
    expect(TELEMETRY_CONSENT_VERSION).toBe("1.0");
    expect(TELEMETRY_CONSENT_TTL_MS).toBe(180 * 24 * 60 * 60 * 1000);
    expect(TELEMETRY_CONSENT_EVENT).toBe("gatetest:telemetry-consent-change");
  });
});

describe("evaluateTelemetryConsent", () => {
  it("fails closed for missing or non-object consent records", () => {
    for (const invalid of [null, undefined, "granted", 123, true, []]) {
      const decision = evaluateTelemetryConsent(invalid, { nowMs: NOW_MS });
      expect(decision).toEqual({
        status: "DENIED",
        replayEnabled: false,
        sendDefaultPii: false,
        reason: "MISSING_OR_MALFORMED_CONSENT",
        consentVersion: null,
        requiredVersion: TELEMETRY_CONSENT_VERSION,
        evaluatedAt: NOW_MS,
      });
    }
  });

  it("grants explicit replay opt-in when record satisfies version and expiry", () => {
    const decision = evaluateTelemetryConsent(
      {
        status: "granted",
        sessionReplay: true,
        sendDefaultPii: false,
        consentVersion: "1.0",
        grantedAt: NOW_MS - 1000,
        expiresAt: NOW_MS + 60_000,
        withdrawnAt: null,
      },
      { nowMs: NOW_MS, requireExpiry: true, maxAgeMs: 10_000 },
    );

    expect(decision).toEqual({
      status: "GRANTED",
      replayEnabled: true,
      sendDefaultPii: false,
      reason: "EXPLICIT_OPT_IN",
      consentVersion: "1.0",
      requiredVersion: "1.0",
      evaluatedAt: NOW_MS,
    });
  });

  it("accepts ISO string timestamps for nowMs, grantedAt, and expiresAt", () => {
    const decision = evaluateTelemetryConsent(
      {
        status: "granted",
        sessionReplay: true,
        consentVersion: "1.0",
        grantedAt: "2026-06-01T11:59:00.000Z",
        expiresAt: "2026-06-01T13:00:00.000Z",
      },
      { nowMs: "2026-06-01T12:00:00.000Z", requireExpiry: true, maxAgeMs: 120_000 },
    );

    expect(decision.status).toBe("GRANTED");
    expect(decision.evaluatedAt).toBe(NOW_MS);
  });

  it("denies withdrawn or revoked consent records", () => {
    const base = {
      status: "granted",
      sessionReplay: true,
      consentVersion: "1.0",
      expiresAt: NOW_MS + 60_000,
    };

    expect(evaluateTelemetryConsent({ ...base, withdrawn: true }, { nowMs: NOW_MS }).reason).toBe(
      "CONSENT_WITHDRAWN",
    );
    expect(evaluateTelemetryConsent({ ...base, revoked: true }, { nowMs: NOW_MS }).reason).toBe(
      "CONSENT_WITHDRAWN",
    );
    expect(evaluateTelemetryConsent({ ...base, withdrawnAt: 0 }, { nowMs: NOW_MS }).reason).toBe(
      "CONSENT_WITHDRAWN",
    );
  });

  it("denies non-granted status values while permitting omitted status", () => {
    for (const status of ["denied", "pending", null]) {
      const decision = evaluateTelemetryConsent(
        { status, sessionReplay: true, consentVersion: "1.0" },
        { nowMs: NOW_MS },
      );
      expect(decision.status).toBe("DENIED");
      expect(decision.reason).toBe("CONSENT_STATUS_DENIED");
    }

    const omittedStatus = evaluateTelemetryConsent(
      { sessionReplay: true, consentVersion: "1.0" },
      { nowMs: NOW_MS },
    );
    expect(omittedStatus.status).toBe("GRANTED");
  });

  it("enforces requiredVersion and rejects version mismatches", () => {
    const mismatch = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: true, consentVersion: "0.9" },
      { nowMs: NOW_MS, requiredVersion: "2.0" },
    );
    expect(mismatch).toEqual({
      status: "DENIED",
      replayEnabled: false,
      sendDefaultPii: false,
      reason: "CONSENT_VERSION_MISMATCH",
      consentVersion: "0.9",
      requiredVersion: "2.0",
      evaluatedAt: NOW_MS,
    });

    const nonStringVersion = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: true, consentVersion: 1 },
      { nowMs: NOW_MS },
    );
    expect(nonStringVersion.reason).toBe("CONSENT_VERSION_MISMATCH");
    expect(nonStringVersion.consentVersion).toBeNull();
  });

  it("enforces expiry parsing, boundary equality, and requireExpiry", () => {
    const malformed = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: true, consentVersion: "1.0", expiresAt: "not-a-date" },
      { nowMs: NOW_MS },
    );
    expect(malformed.reason).toBe("MALFORMED_EXPIRY");

    const expiredExact = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: true, consentVersion: "1.0", expiresAt: NOW_MS },
      { nowMs: NOW_MS },
    );
    expect(expiredExact.reason).toBe("CONSENT_EXPIRED");

    const missingRequired = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: true, consentVersion: "1.0" },
      { nowMs: NOW_MS, requireExpiry: true },
    );
    expect(missingRequired.reason).toBe("MISSING_EXPIRY");
  });

  it("enforces maxAgeMs policy and grantedAt validation", () => {
    const base = { status: "granted", sessionReplay: true, consentVersion: "1.0" };

    for (const badMaxAge of [0, -100, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(evaluateTelemetryConsent({ ...base, grantedAt: NOW_MS }, { nowMs: NOW_MS, maxAgeMs: badMaxAge }).reason).toBe(
        "MALFORMED_POLICY",
      );
    }

    expect(evaluateTelemetryConsent(base, { nowMs: NOW_MS, maxAgeMs: 1000 }).reason).toBe("MISSING_TIMESTAMP");
    expect(evaluateTelemetryConsent({ ...base, grantedAt: "bad-ts" }, { nowMs: NOW_MS }).reason).toBe(
      "MALFORMED_TIMESTAMP",
    );

    expect(
      evaluateTelemetryConsent({ ...base, grantedAt: NOW_MS - 1000 }, { nowMs: NOW_MS, maxAgeMs: 1000 }).status,
    ).toBe("GRANTED");
    expect(
      evaluateTelemetryConsent({ ...base, grantedAt: NOW_MS - 1001 }, { nowMs: NOW_MS, maxAgeMs: 1000 }).reason,
    ).toBe("CONSENT_EXPIRED");
  });

  it("requires explicit opt-in and blocks PII unless allowPiiOptIn is enabled", () => {
    const noOptIn = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: false, sendDefaultPii: false, consentVersion: "1.0" },
      { nowMs: NOW_MS },
    );
    expect(noOptIn.reason).toBe("NO_EXPLICIT_OPT_IN");

    const piiBlocked = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: false, sendDefaultPii: true, consentVersion: "1.0" },
      { nowMs: NOW_MS },
    );
    expect(piiBlocked.status).toBe("DENIED");
    expect(piiBlocked.reason).toBe("NO_EXPLICIT_OPT_IN");
    expect(piiBlocked.sendDefaultPii).toBe(false);

    const piiAllowed = evaluateTelemetryConsent(
      { status: "granted", sessionReplay: false, sendDefaultPii: true, consentVersion: "1.0" },
      { nowMs: NOW_MS, allowPiiOptIn: true },
    );
    expect(piiAllowed.status).toBe("GRANTED");
    expect(piiAllowed.replayEnabled).toBe(false);
    expect(piiAllowed.sendDefaultPii).toBe(true);
  });
});

describe("buildSentryReplayOptions", () => {
  it("returns zeroed replay sample rates and strict masking when consent is denied", () => {
    const opts = buildSentryReplayOptions(null, {
      nowMs: NOW_MS,
      replaysSessionSampleRate: 0.8,
      replaysOnErrorSampleRate: 1.0,
    });

    expect(opts).toEqual({
      consentStatus: "DENIED",
      replayEnabled: false,
      replaysSessionSampleRate: 0,
      replaysOnErrorSampleRate: 0,
      sendDefaultPii: false,
      maskAllText: true,
      blockAllMedia: true,
      reason: "MISSING_OR_MALFORMED_CONSENT",
    });
  });

  it("uses default rates and clamps custom sample rates when replay is granted", () => {
    const record = { status: "granted", sessionReplay: true, consentVersion: "1.0" };

    const defaults = buildSentryReplayOptions(record, { nowMs: NOW_MS });
    expect(defaults).toEqual({
      consentStatus: "GRANTED",
      replayEnabled: true,
      replaysSessionSampleRate: 0.1,
      replaysOnErrorSampleRate: 1.0,
      sendDefaultPii: false,
      maskAllText: true,
      blockAllMedia: true,
      reason: "EXPLICIT_OPT_IN",
    });

    const clamped = buildSentryReplayOptions(record, {
      nowMs: NOW_MS,
      replaysSessionSampleRate: -0.5,
      replaysOnErrorSampleRate: 2.5,
    });
    expect(clamped.replaysSessionSampleRate).toBe(0);
    expect(clamped.replaysOnErrorSampleRate).toBe(1);

    const fallbackOnNonFinite = buildSentryReplayOptions(record, {
      nowMs: NOW_MS,
      replaysSessionSampleRate: Number.NaN,
      replaysOnErrorSampleRate: Number.POSITIVE_INFINITY,
    });
    expect(fallbackOnNonFinite.replaysSessionSampleRate).toBe(0.1);
    expect(fallbackOnNonFinite.replaysOnErrorSampleRate).toBe(1.0);
  });

  it("keeps replay sample rates at 0 when only PII consent is granted", () => {
    const opts = buildSentryReplayOptions(
      { status: "granted", sessionReplay: false, sendDefaultPii: true, consentVersion: "1.0" },
      { nowMs: NOW_MS, allowPiiOptIn: true, replaysSessionSampleRate: 0.5, replaysOnErrorSampleRate: 0.9 },
    );

    expect(opts.consentStatus).toBe("GRANTED");
    expect(opts.replayEnabled).toBe(false);
    expect(opts.replaysSessionSampleRate).toBe(0);
    expect(opts.replaysOnErrorSampleRate).toBe(0);
    expect(opts.sendDefaultPii).toBe(true);
    expect(opts.maskAllText).toBe(true);
    expect(opts.blockAllMedia).toBe(true);
  });
});

describe("storage reads and queries (getConsent, hasConsent, hasRecordedConsentChoice)", () => {
  it("getConsent fails closed on null storage, missing keys, invalid JSON, non-objects, and storage errors", () => {
    expect(getConsent(null)).toBeNull();
    expect(getConsent(createMemoryStorage())).toBeNull();
    expect(getConsent(createMemoryStorage({ [TELEMETRY_CONSENT_STORAGE_KEY]: "{not-json" }))).toBeNull();
    expect(getConsent(createMemoryStorage({ [TELEMETRY_CONSENT_STORAGE_KEY]: "[1,2,3]" }))).toBeNull();
    expect(getConsent(createMemoryStorage({ [TELEMETRY_CONSENT_STORAGE_KEY]: "\"str\"" }))).toBeNull();
    expect(getConsent(createMemoryStorage({ [TELEMETRY_CONSENT_STORAGE_KEY]: "null" }))).toBeNull();
    expect(getConsent(createThrowingStorage())).toBeNull();
  });

  it("hasConsent evaluates replay and pii scopes accurately", () => {
    const storage = createMemoryStorage();
    expect(hasConsent("replay", storage, { nowMs: NOW_MS })).toBe(false);

    grantTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: 60_000 });
    expect(hasConsent("replay", storage, { nowMs: NOW_MS })).toBe(true);
    expect(hasConsent(undefined, storage, { nowMs: NOW_MS })).toBe(true);
    expect(hasConsent("pii", storage, { nowMs: NOW_MS, allowPiiOptIn: true })).toBe(false);
    expect(hasConsent("replay", storage, { nowMs: NOW_MS + 60_000 })).toBe(false);

    storage.setItem(
      TELEMETRY_CONSENT_STORAGE_KEY,
      JSON.stringify({
        status: "granted",
        sessionReplay: false,
        sendDefaultPii: true,
        consentVersion: TELEMETRY_CONSENT_VERSION,
        expiresAt: NOW_MS + 60_000,
      }),
    );
    expect(hasConsent("pii", storage, { nowMs: NOW_MS })).toBe(false);
    expect(hasConsent("pii", storage, { nowMs: NOW_MS, allowPiiOptIn: true })).toBe(true);
    expect(hasConsent("replay", storage, { nowMs: NOW_MS, allowPiiOptIn: true })).toBe(false);
  });

  it("hasRecordedConsentChoice distinguishes valid choices from expired, version-mismatched, or invalid records", () => {
    const storage = createMemoryStorage();
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(false);

    grantTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: 10_000 });
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(true);
    expect(hasRecordedConsentChoice(storage, NOW_MS + 10_000)).toBe(false);

    declineTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: 10_000 });
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(true);

    revokeTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: 10_000 });
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(true);

    // Version mismatch returns false
    storage.setItem(
      TELEMETRY_CONSENT_STORAGE_KEY,
      JSON.stringify({ status: "denied", consentVersion: "0.9", expiresAt: NOW_MS + 10_000 }),
    );
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(false);

    // Granted record without explicit replay opt-in fails evaluation
    storage.setItem(
      TELEMETRY_CONSENT_STORAGE_KEY,
      JSON.stringify({
        status: "granted",
        sessionReplay: false,
        consentVersion: TELEMETRY_CONSENT_VERSION,
        expiresAt: NOW_MS + 10_000,
      }),
    );
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(false);

    // Unrecognized status without withdrawn flag returns false
    storage.setItem(
      TELEMETRY_CONSENT_STORAGE_KEY,
      JSON.stringify({
        status: "unknown",
        consentVersion: TELEMETRY_CONSENT_VERSION,
        expiresAt: NOW_MS + 10_000,
      }),
    );
    expect(hasRecordedConsentChoice(storage, NOW_MS)).toBe(false);
  });
});

describe("consent mutations and subscriptions", () => {
  it("grantTelemetryConsent, declineTelemetryConsent, and revokeTelemetryConsent persist expected records", () => {
    const storage = createMemoryStorage();

    const granted = grantTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: 5000 });
    expect(granted).toEqual({
      status: "granted",
      sessionReplay: true,
      sendDefaultPii: false,
      consentVersion: TELEMETRY_CONSENT_VERSION,
      grantedAt: NOW_MS,
      expiresAt: NOW_MS + 5000,
    });
    expect(getConsent(storage)).toEqual(granted);

    const declined = declineTelemetryConsent({ storage, nowMs: NOW_MS, ttlMs: -1 });
    expect(declined).toEqual({
      status: "denied",
      sessionReplay: false,
      sendDefaultPii: false,
      consentVersion: TELEMETRY_CONSENT_VERSION,
      grantedAt: null,
      expiresAt: NOW_MS + TELEMETRY_CONSENT_TTL_MS,
    });
    expect(getConsent(storage)).toEqual(declined);

    const revoked = revokeTelemetryConsent({ storage, nowMs: NOW_MS + 100 });
    expect(revoked).toEqual({
      status: "denied",
      sessionReplay: false,
      sendDefaultPii: false,
      consentVersion: TELEMETRY_CONSENT_VERSION,
      grantedAt: null,
      expiresAt: NOW_MS + 100 + TELEMETRY_CONSENT_TTL_MS,
      withdrawn: true,
      withdrawnAt: NOW_MS + 100,
    });
    expect(getConsent(storage)).toEqual(revoked);
  });

  it("suppresses grant event when storage persistence fails, but still broadcasts decline and revoke", () => {
    const mockWindow = installMockWindow();
    const brokenStorage = createThrowingStorage();

    const granted = grantTelemetryConsent({ storage: brokenStorage, nowMs: NOW_MS });
    expect(granted.status).toBe("granted");
    expect(mockWindow.dispatched).toHaveLength(0);

    const declined = declineTelemetryConsent({ storage: brokenStorage, nowMs: NOW_MS });
    expect(declined.status).toBe("denied");
    expect(mockWindow.dispatched).toHaveLength(1);
    expect(mockWindow.dispatched[0]?.type).toBe(TELEMETRY_CONSENT_EVENT);

    const revoked = revokeTelemetryConsent({ storage: brokenStorage, nowMs: NOW_MS });
    expect(revoked.withdrawn).toBe(true);
    expect(mockWindow.dispatched).toHaveLength(2);
  });

  it("subscribeTelemetryConsent is a no-op without window and reacts to consent and storage events with window", () => {
    delete globalWithWindow.window;
    const noopUnsub = subscribeTelemetryConsent(() => {
      throw new Error("should not be invoked");
    });
    expect(() => noopUnsub()).not.toThrow();

    const storage = createMemoryStorage();
    const mockWindow = installMockWindow(storage);
    const observed: Array<Record<string, unknown> | null> = [];

    const unsubscribe = subscribeTelemetryConsent((record) => {
      observed.push(record);
    });

    grantTelemetryConsent({ nowMs: NOW_MS });
    expect(observed).toHaveLength(1);
    expect(observed[0]?.status).toBe("granted");

    // Unrelated storage key is ignored
    mockWindow.emit("storage", { key: "unrelated-key" });
    expect(observed).toHaveLength(1);

    // Matching storage key notifies subscriber
    storage.setItem(
      TELEMETRY_CONSENT_STORAGE_KEY,
      JSON.stringify({ status: "denied", consentVersion: TELEMETRY_CONSENT_VERSION, expiresAt: NOW_MS + 1000 }),
    );
    mockWindow.emit("storage", { key: TELEMETRY_CONSENT_STORAGE_KEY });
    expect(observed).toHaveLength(2);
    expect(observed[1]?.status).toBe("denied");

    // Full storage clear (key === null) notifies subscriber with null
    storage.removeItem(TELEMETRY_CONSENT_STORAGE_KEY);
    mockWindow.emit("storage", { key: null });
    expect(observed).toHaveLength(3);
    expect(observed[2]).toBeNull();

    // Unsubscribe detaches both listeners
    unsubscribe();
    grantTelemetryConsent({ nowMs: NOW_MS });
    mockWindow.emit("storage", { key: TELEMETRY_CONSENT_STORAGE_KEY });
    expect(observed).toHaveLength(3);
  });
});
