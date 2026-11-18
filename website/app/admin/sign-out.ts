/**
 * The admin sign-out request, kept pure so it can be tested with a fake fetch.
 * Returns { ok, error }: the caller navigates only when ok, and shows `error`
 * otherwise, never reloading into the same signed-in page unannounced.
 */
export interface SignOutResult {
  ok: boolean;
  error: string | null;
}

type FetchLike = (
  url: string,
  init: { method: string; credentials: "same-origin" },
) => Promise<{ ok: boolean; status: number }>;

export async function requestAdminSignOut(fetcher: FetchLike): Promise<SignOutResult> {
  try {
    const res = await fetcher("/api/admin/auth", { method: "DELETE", credentials: "same-origin" });
    if (res.ok) return { ok: true, error: null };
    return { ok: false, error: `Sign out was refused (${res.status}). You are still signed in; try again.` };
  } catch {
    return { ok: false, error: "Could not reach the server. You are still signed in; try again." };
  }
}
