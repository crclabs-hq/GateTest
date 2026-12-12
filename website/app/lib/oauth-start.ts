/**
 * The one definition of "initiate an OAuth login" (Doctrine #4). Every
 * provider's /api/auth/<provider> route used to repeat this: answer a page
 * when unconfigured, set the CSRF state cookie, carry a validated `next`
 * through its own httpOnly cookie, redirect to the provider.
 *
 * Cookies: `<prefix>_oauth_state`, `<prefix>_oauth_next` and any
 * `<prefix>_oauth_<name>` extras (Gluecron's PKCE verifier) are httpOnly,
 * SameSite=Lax, Secure in production, 600 s, path "/". The callback routes
 * read them back by the same names.
 */

import { NextResponse, type NextRequest } from "next/server";
import { cookies } from "next/headers";
import { generateState } from "./customer-session";
import { authUnavailable } from "./auth-unavailable";
import { safeNext } from "./session-gate";

const COOKIE_MAX_AGE = 600; // 10 minutes

interface StartOptions<C> {
  /** Label shown on the "unavailable" page. */
  label: string;
  /** Cookie prefix: gh, gl, goog, glc. */
  prefix: string;
  status: { ok: boolean; config?: C };
  /** The provider redirect, plus extra cookie suffixes (e.g. `pkce`) to set beside the state. */
  build: (config: C, state: string) => Promise<{ url: string; cookies?: Record<string, string> }> | { url: string; cookies?: Record<string, string> };
}

export async function startOAuth<C>(request: NextRequest, opts: StartOptions<C>) {
  const { status, prefix } = opts;
  if (!status.ok || !status.config) {
    // A page, never a JSON body naming our unset env vars (lib/auth-unavailable.ts).
    return authUnavailable(opts.label);
  }

  const state = generateState();
  const built = await opts.build(status.config, state);
  const cookieStore = await cookies();
  const set = (name: string, value: string) =>
    cookieStore.set(`${prefix}_oauth_${name}`, value, {
      httpOnly: true,
      sameSite: "lax",
      secure: process.env.NODE_ENV === "production",
      maxAge: COOKIE_MAX_AGE,
      path: "/",
    });

  // CSRF state, then any provider extras (PKCE verifier).
  set("state", state);
  for (const [name, value] of Object.entries(built.cookies ?? {})) set(name, value);

  // Where to land after the callback: the page the visitor was sent here
  // from (/login?next=…). Same-origin paths only — see safeNext().
  const next = safeNext(request.nextUrl.searchParams.get("next"));
  if (next) set("next", next);
  else cookieStore.delete(`${prefix}_oauth_next`);

  return NextResponse.redirect(built.url);
}
