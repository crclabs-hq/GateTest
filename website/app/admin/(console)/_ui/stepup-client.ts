/**
 * Browser side of the step-up API (website/app/api/control/stepup/*, PR 7683).
 * Every verify call binds the grant to `{ action, inputSha256 }`: the server
 * mints a single-use grant for exactly that action and input.
 */

export const STEPUP_URLS = {
  passkeyOptions: "/api/control/stepup/passkey/auth/options",
  passkeyVerify: "/api/control/stepup/passkey/auth/verify",
  totp: "/api/control/stepup/totp/verify",
  recovery: "/api/control/stepup/recovery/verify",
} as const;

export interface Binding {
  action: string;
  inputSha256: string;
}

export type StepUpOutcome =
  | { state: "granted" }
  | { state: "refused"; message: string }
  | { state: "not_checked"; message: string }
  | { state: "no_passkey" };

/** Map the route's status codes (200, 401 verification_failed, 403, 404 no_passkey, 429 locked, 503) to one outcome. */
export function outcomeOf(status: number): StepUpOutcome {
  if (status === 200) return { state: "granted" };
  if (status === 404) return { state: "no_passkey" };
  if (status === 401) return { state: "refused", message: "That did not verify." };
  if (status === 429) return { state: "refused", message: "Too many attempts. This account is locked for now." };
  if (status === 403) return { state: "refused", message: "This console session may not step up." };
  if (status === 400) return { state: "refused", message: "The request was not accepted." };
  return { state: "not_checked", message: "NOT CHECKED: the step-up service is unavailable, so nothing was verified." };
}

async function post(url: string, body: unknown): Promise<Response> {
  return fetch(url, {
    method: "POST",
    credentials: "same-origin",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });
}

const DOWN: StepUpOutcome = { state: "not_checked", message: "NOT CHECKED: the step-up service did not answer." };

/** A TOTP code (`kind: "totp"`) or a recovery code (`kind: "recovery"`). */
export async function verifyCode(kind: "totp" | "recovery", code: string, binding: Binding): Promise<StepUpOutcome> {
  try {
    const res = await post(kind === "totp" ? STEPUP_URLS.totp : STEPUP_URLS.recovery, { ...binding, code });
    return outcomeOf(res.status);
  } catch {
    return DOWN;
  }
}

/** Passkey: options, the browser's assertion, then verify. A 404 from options means none is enrolled. */
export async function verifyPasskey(binding: Binding): Promise<StepUpOutcome> {
  try {
    const opts = await post(STEPUP_URLS.passkeyOptions, {});
    if (opts.status !== 200) return outcomeOf(opts.status);
    const { options } = (await opts.json()) as { options: Parameters<typeof import("@simplewebauthn/browser").startAuthentication>[0]["optionsJSON"] };
    const { startAuthentication } = await import("@simplewebauthn/browser");
    const response = await startAuthentication({ optionsJSON: options });
    const res = await post(STEPUP_URLS.passkeyVerify, { ...binding, response });
    return outcomeOf(res.status);
  } catch (err) {
    const cancelled = err instanceof Error && err.name === "NotAllowedError";
    return cancelled ? { state: "refused", message: "The passkey prompt was cancelled." } : DOWN;
  }
}
