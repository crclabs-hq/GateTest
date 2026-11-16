/**
 * The route-side gate for "this request names a repository": the caller must
 * be a signed-in customer whose e-mail the provider verified, and must own
 * that repository (lib/repo-ownership.js). Anything else is a refusal the
 * route returns as is: 401 signed out, 403 not the repository's tenant (also
 * for an unverified e-mail), 503 when ownership could not be checked. A
 * refusal never says whether the repository exists.
 */

import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getDb } from "./db";
import { githubApi } from "./github-app";
import { CUSTOMER_COOKIE_NAME, verifyCustomerSession } from "./customer-session";
import { accountOfSession } from "./verified-account-core.js";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { customerOwnsRepo } = require("./repo-ownership") as {
  customerOwnsRepo: (o: { sql: unknown; email: string; repoUrl: string; userToken: string | null; githubApi: typeof githubApi }) => Promise<{ state: "owned" | "not_owned" | "not_checked" }>;
};

export type RepoTenant = { ok: true; email: string } | { ok: false; response: NextResponse };

const refuse = (status: number, error: string): RepoTenant => ({
  ok: false,
  response: NextResponse.json({ ok: false, error }, { status, headers: { "Cache-Control": "no-store" } }),
});

export async function requireRepoTenant(repoUrl: string): Promise<RepoTenant> {
  const secret = process.env.SESSION_SECRET || "";
  const store = await cookies();
  const session = secret ? verifyCustomerSession(store.get(CUSTOMER_COOKIE_NAME)?.value, secret) : null;
  const account = accountOfSession(session);
  if (account.state === "signed_out") return refuse(401, "sign in required");
  if (account.state !== "verified") return refuse(403, "verified e-mail required");
  const email = account.email;
  let owned: { state: string };
  try {
    owned = await customerOwnsRepo({ sql: getDb(), email, repoUrl, userToken: account.accessToken, githubApi });
  } catch {
    return refuse(503, "ownership could not be checked"); // error-ok: not_checked authorises nothing
  }
  if (owned.state === "not_checked") return refuse(503, "ownership could not be checked");
  if (owned.state !== "owned") return refuse(403, "not your repository");
  return { ok: true, email };
}
