import type { Metadata } from "next";
import Link from "next/link";
import { cookies } from "next/headers";
import { redirect } from "next/navigation";
import {
  CUSTOMER_COOKIE_NAME,
  getOAuthConfig,
  getGitLabOAuthConfig,
  getGoogleOAuthConfig,
  getGluecronOAuthConfig,
  verifyCustomerSession,
} from "@/app/lib/customer-session";
import { safeNext } from "@/app/lib/session-gate";
import { signInProviders, ERROR_COPY, GENERIC_ERROR } from "@/app/lib/sign-in-providers";
import { PASSWORD_AUTH_ENABLED } from "@/app/lib/auth-features";
import { CLAIM_COOKIE, pendingClaim } from "@/app/lib/scan-claim-server";
import { SignInSentence, UnavailableRow, AuthMessage, SignInConsent, SignInScopeLine, ProviderIcon } from "@/app/components/SignInParts";
import { siteUrl } from "@/app/lib/site-url";

/**
 * /login — the only sign-in screen (#810; providers per owner directive
 * 2026-09-29; onboarding audit 05-synthesis.md §3 "Sign in", PR 6).
 *
 * Anonymous: one button per provider this deployment can actually serve,
 * decided server-side (sign-in-providers.js), and every way in that exists
 * but is not switched on here as an unavailable row with its reason. Signing
 * in IS how an account starts — one sentence says so, shared with the
 * register page (SignInParts.tsx). When the visitor pressed "Save this scan"
 * on a result, the page is headed "Save this scan" and names the scan that
 * comes with them (the pending claim, lib/scan-claim.js). Signed in: straight
 * on to `next`, or /dashboard. /register, /signup and /sign-up are permanent
 * redirects here (next.config.ts). `website/proxy.ts` sends anonymous
 * requests for protected pages here with `?next=<path>`. A failed sign-in
 * comes back with `?error=` and keeps `next`, so every button still leads
 * back to where the visitor began.
 */

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/login") },
  title: "Sign in — GateTest",
  description: "Sign in to GateTest to see your scan history and usage.",
  robots: { index: false, follow: true },
};

export const dynamic = "force-dynamic";

// Codes the OAuth callbacks redirect with live in sign-in-providers.js (one
// definition, shared with the tests); this alias keeps the name the page has
// always used.
const ERRORS: Record<string, string> = ERROR_COPY;

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; error?: string | string[] }>;
}) {
  const params = await searchParams;
  const first = (v: string | string[] | undefined) => (Array.isArray(v) ? v[0] : v);
  const next = safeNext(first(params.next) ?? null);

  const github = getOAuthConfig();
  const google = getGoogleOAuthConfig();
  const gitlab = getGitLabOAuthConfig();
  const gluecron = getGluecronOAuthConfig();

  // Every provider signs the same cookie with SESSION_SECRET; any configured
  // one can vouch for an existing session.
  const sessionSecret =
    github.config?.sessionSecret ??
    google.config?.sessionSecret ??
    gitlab.config?.sessionSecret ??
    gluecron.config?.sessionSecret;
  const cookieStore = await cookies();
  if (sessionSecret) {
    const session = verifyCustomerSession(cookieStore.get(CUSTOMER_COOKIE_NAME)?.value, sessionSecret);
    if (session) redirect(next ?? "/dashboard");
  }

  const errorCode = first(params.error);
  const errorMessage = errorCode ? ERRORS[errorCode] ?? GENERIC_ERROR : null;

  const entries = signInProviders({
    available: { github: github.ok, google: google.ok, gitlab: gitlab.ok, gluecron: gluecron.ok },
    next,
    passwordAuth: PASSWORD_AUTH_ENABLED,
  });
  const links = entries.filter((e) => e.href);
  const unavailable = entries.filter((e) => !e.href);
  const claim = sessionSecret ? pendingClaim(cookieStore.get(CLAIM_COOKIE)?.value, sessionSecret) : null;

  return (
    <div className="flex-1 flex items-center justify-center bg-background px-6 py-16 sm:py-24">
      <div className="max-w-sm w-full text-center">
        <h1 className="font-display text-2xl sm:text-3xl font-bold tracking-tight text-foreground mb-2">
          {claim ? "Save this scan" : "Sign in to GateTest"}
        </h1>
        <SignInSentence scanId={claim?.scanId ?? null} className="mb-8" />
        {errorMessage && (
          <AuthMessage kind="error">{errorMessage}</AuthMessage>
        )}
        {links.length > 0 ? (
          <ul className="grid gap-3 list-none p-0 m-0" aria-label="Ways to sign in">
            {links.map((e, i) => (
              <li key={e.id}>
                <a
                  href={e.href}
                  className={`${i === 0 ? "btn-cta" : "border border-border text-foreground hover:border-foreground"} w-full min-h-11 py-3.5 text-sm block text-center rounded-xl font-semibold focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent`}
                >
                  <span className="inline-flex items-center justify-center gap-2.5">
                    <ProviderIcon id={e.id} />
                    {e.label}
                  </span>
                </a>
              </li>
            ))}
          </ul>
        ) : (
          <p className="text-sm text-muted">
            Sign-in is not available on this deployment right now. The free scan on the
            playground needs no account.
          </p>
        )}
        {unavailable.length > 0 && (
          <ul className="grid gap-2 list-none p-0 mt-3" aria-label="Not available here">
            {unavailable.map((e) => <UnavailableRow key={e.id} label={e.label} reason={e.note ?? ""} />)}
          </ul>
        )}
        <SignInScopeLine className="mt-6" />
        <SignInConsent className="mt-2" />
        <div className="mt-4">
          <Link href="/" className="inline-flex items-center min-h-6 text-sm text-muted hover:text-foreground">
            &larr; Back to GateTest
          </Link>
        </div>
      </div>
    </div>
  );
}
