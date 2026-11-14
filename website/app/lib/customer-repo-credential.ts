/**
 * The credential a CUSTOMER-initiated paid run may read and write a repository
 * with. Never the server's own env token (GITHUB_TOKEN / GATETEST_GITHUB_TOKEN /
 * the Gluecron API token): that token can reach any repository the operator can,
 * so using it for a customer's named repository lets any buyer read a private
 * repository and open a PR on it. Only a credential that PROVES the customer's
 * access qualifies:
 *   - the customer's own OAuth token from their signed-in session, when GitHub
 *     says that token may push to the repository; or
 *   - an App installation token, when the App is installed on that repository AND
 *     the signed-in customer is linked to the installation (repo-ownership.js).
 * Anything else is a refusal the route returns as is (403 sign in / install the
 * App, 503 ownership could not be checked). The admin/operator path does not come
 * through here: it is chosen by the routes' existing admin-session check
 * (isAdminRequestSameOriginAsync) and keeps resolveRepoAuth.
 *
 * `deps` exist so a test drives every branch with fakes; the defaults are the
 * real session cookie, database, GitHub client and App.
 */

import { getDb } from "./db";
import { githubApi } from "./github-app";
import { appInstallationToken } from "./app-installation-token";
import { appInstallUrl } from "./github-app-permissions";
import { sessionAccount, type SessionAccount } from "./verified-account";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { canonicalRepo } = require("./paid-session") as { canonicalRepo: (u: string) => { key: string } | null };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { customerOwnsRepo } = require("./repo-ownership") as {
  customerOwnsRepo: (o: { sql: unknown; email: string; repoUrl: string; userToken: string | null; githubApi: unknown }) => Promise<{ state: "owned" | "not_owned" | "not_checked"; via?: string }>;
};

export type CustomerSessionFacts = { email: string; emailVerified: boolean; oauthToken: string | null };

export type CustomerCredential =
  | { ok: true; token: string; source: "customer-session" | "app-installation" }
  | { ok: false; status: 403 | 503; error: string; hint?: string; reason: "no_proving_credential" | "host_not_supported" | "not_checked" };

/**
 * The session facts a credential may rest on, from the ONE verified-account helper. Only a verified
 * account is an identity: a signed-out or unverified session is null (the same as no session), and
 * an unverified session's OAuth token is never carried, so it can neither be matched to an account
 * that owns a repository nor be used as the buyer's credential.
 */
export function verifiedFacts(account: SessionAccount): CustomerSessionFacts | null {
  if (account.state !== "verified") return null;
  return { email: account.email, emailVerified: true, oauthToken: account.accessToken };
}

export interface CredentialDeps {
  readSession: () => Promise<CustomerSessionFacts | null>;
  ownsRepo: (o: { email: string; repoUrl: string; userToken: string | null }) => Promise<{ state: "owned" | "not_owned" | "not_checked"; via?: string }>;
  /** An installation token for the repository, or null when the App is not installed on it. */
  installationToken: (owner: string, repo: string) => Promise<string | null>;
}

const SIGN_IN_OR_INSTALL = `Sign in with the account that owns this repository, or install the GateTest GitHub App on it, then run this again.`;
const refuse = (status: 403 | 503, error: string, hint?: string, reason: "no_proving_credential" | "host_not_supported" | "not_checked" = status === 503 ? "not_checked" : "no_proving_credential"): CustomerCredential => ({ ok: false, status, error, hint, reason });

const defaultDeps: CredentialDeps = {
  async readSession() {
    return verifiedFacts(await sessionAccount());
  },
  ownsRepo: (o) => customerOwnsRepo({ sql: getDb(), email: o.email, repoUrl: o.repoUrl, userToken: o.userToken, githubApi }),
  installationToken: appInstallationToken,
};

export async function resolveCustomerRepoCredential(
  target: { owner: string; repo: string; repoUrl: string },
  deps: CredentialDeps = defaultDeps,
): Promise<CustomerCredential> {
  // Ownership can be proven on GitHub only. Another host is not "try again later": say so.
  if (!target.repoUrl || !/^github\.com\//.test(canonicalRepo(target.repoUrl)?.key ?? "")) {
    return refuse(403, "Paid fix runs are not available yet for repositories on this git host.", undefined, "host_not_supported");
  }
  let session: CustomerSessionFacts | null;
  try { session = await deps.readSession(); } catch { session = null; } // error-ok: no readable session is no credential
  if (!session || !session.emailVerified) return refuse(403, "Sign in with a verified account to run this on your repository.", SIGN_IN_OR_INSTALL);
  let owned: { state: "owned" | "not_owned" | "not_checked"; via?: string };
  try {
    owned = await deps.ownsRepo({ email: session.email, repoUrl: target.repoUrl, userToken: session.oauthToken });
  } catch { // error-ok: not_checked authorises nothing
    return refuse(503, "Ownership of this repository could not be checked right now. Try again in a minute.");
  }
  if (owned.state === "not_checked") return refuse(503, "Ownership of this repository could not be checked right now. Try again in a minute.");
  if (owned.state !== "owned") return refuse(403, "This account does not have write access to that repository.", SIGN_IN_OR_INSTALL);
  if (owned.via === "host-permission" && session.oauthToken) return { ok: true, token: session.oauthToken, source: "customer-session" };
  const token = await deps.installationToken(target.owner, target.repo);
  if (token) return { ok: true, token, source: "app-installation" };
  return refuse(403, "The GateTest GitHub App is not installed on this repository.", `Install it at ${appInstallUrl()} or sign in with an account that can push to the repository.`);
}

/**
 * The credential a paid SCAN reads with: a proving one when the customer has one,
 * otherwise anonymous (an empty token). A public repository reads anonymously; a
 * private one then fails its tree read and the run ends as a recorded failure that
 * says why. Never the server's env token.
 */
export async function readCredentialOrAnonymous(
  target: { owner: string; repo: string; repoUrl: string },
  deps?: CredentialDeps,
): Promise<{ token: string; source: string; error?: string }> {
  const cred = await resolveCustomerRepoCredential(target, deps);
  if (cred.ok) return { token: cred.token, source: cred.source };
  return { token: "", source: "anonymous", error: `${cred.error} A private repository can only be scanned with a credential that proves your access.` };
}
