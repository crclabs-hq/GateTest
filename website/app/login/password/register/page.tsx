import type { Metadata } from "next";
import Link from "next/link";
import { notFound } from "next/navigation";
import { PASSWORD_AUTH_ENABLED } from "@/app/lib/auth-features";
import { safeNext } from "@/app/lib/session-gate";
import { PASSWORD_MIN_LENGTH } from "@/app/lib/password-auth-core";
import { PasswordAuthShell, Field, SubmitButton, copyFor, first } from "@/app/components/PasswordAuthShell";
import { cookies } from "next/headers";
import { SignInSentence, UnavailableRow, SignInConsent } from "@/app/components/SignInParts";
import { CLAIM_COOKIE, pendingClaim } from "@/app/lib/scan-claim-server";
import { sessionSecret } from "@/app/lib/password-auth-http";
import { getOAuthConfig, getGoogleOAuthConfig, getGitLabOAuthConfig, getGluecronOAuthConfig } from "@/app/lib/customer-session";
import { signInProviders } from "@/app/lib/sign-in-providers";
import { siteUrl } from "@/app/lib/site-url";

/**
 * /login/password/register — create an email + password account.
 *
 * Posts to /api/auth/password/register. The account is not usable until
 * the confirmation link in the e-mail is clicked; the page says the same
 * thing whether or not the address was already known.
 *
 * It says the same one sentence as /login (SignInParts.tsx): signing in
 * creates the account, and a scan being saved comes along. The way back to
 * /login names the other ways in from the same list /login renders, and any
 * that is not available here (Merjax until it is switched on) is shown
 * with its reason, exactly as on /login.
 */

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/login/password/register") },
  title: "Create an account — GateTest",
  description: "Create a GateTest account with your email address and a password.",
  robots: { index: false, follow: true },
};

export const dynamic = "force-dynamic";

export default async function PasswordRegisterPage({
  searchParams,
}: {
  searchParams: Promise<{ next?: string | string[]; error?: string | string[]; notice?: string | string[] }>;
}) {
  if (!PASSWORD_AUTH_ENABLED) notFound();
  const params = await searchParams;
  const next = safeNext(first(params.next) ?? null);
  const { error, notice } = copyFor(first(params.error), first(params.notice));
  const q = next ? `?next=${encodeURIComponent(next)}` : "";
  const secret = sessionSecret();
  const claim = secret ? pendingClaim((await cookies()).get(CLAIM_COOKIE)?.value, secret) : null;
  const ways = signInProviders({
    available: {
      github: getOAuthConfig().ok,
      google: getGoogleOAuthConfig().ok,
      gitlab: getGitLabOAuthConfig().ok,
      gluecron: getGluecronOAuthConfig().ok,
    },
  });
  const otherWays = ways.filter((e) => e.href && e.id !== "password").map((e) => e.label.replace(/^(Sign in|Continue) with /, ""));
  const unavailable = ways.filter((e) => !e.href && e.id !== "password");

  return (
    <PasswordAuthShell
      title="Create an account"
      intro={
        <>
          <SignInSentence as="span" scanId={claim?.scanId ?? null} className="block mb-2" />
          {`Choose a password of at least ${PASSWORD_MIN_LENGTH} characters. We will send a link to confirm your email address before the password works.`}
        </>
      }
      error={error}
      notice={notice}
      footer={
        <>
          <p>
            Already have one?{" "}
            <Link href={`/login/password${q}`} className="hover:text-foreground">Sign in</Link>
          </p>
          {otherWays.length > 0 && (
            <p>
              <Link href={`/login${q}`} className="hover:text-foreground">&larr; Sign in with {otherWays.join(" or ")} instead</Link>
            </p>
          )}
          {unavailable.length > 0 && (
            <ul className="grid gap-2 list-none p-0 m-0" aria-label="Not available here">
              {unavailable.map((e) => <UnavailableRow key={e.id} label={e.label} reason={e.note ?? ""} />)}
            </ul>
          )}
        </>
      }
    >
      {notice ? null : (
        <form method="post" action="/api/auth/password/register">
          {next && <input type="hidden" name="next" value={next} />}
          <Field id="email" label="Email address" type="email" autoComplete="email" placeholder="you@example.com" />
          <Field id="password" label="Password" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} />
          <Field id="password_confirm" label="Password again" type="password" autoComplete="new-password" minLength={PASSWORD_MIN_LENGTH} />
          <SignInConsent className="mb-4" />
          <SubmitButton pendingLabel="Creating account...">Create account</SubmitButton>
        </form>
      )}
    </PasswordAuthShell>
  );
}
