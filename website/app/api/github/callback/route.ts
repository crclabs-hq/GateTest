/**
 * GitHub App Installation Callback
 *
 * After a user installs the GateTest GitHub App, GitHub redirects here with
 * installation_id and setup_action parameters. We persist the installation_id
 * against the currently-signed-in customer (if any), then redirect to the
 * success page.
 *
 * URL: https://gatetest.io/api/github/callback?installation_id=123&setup_action=install
 *
 * Persistence: Neon Postgres `installations` table via
 * `website/app/lib/installation-store.js`. Per the Bible, installation_id is
 * a long-lived mapping (not per-scan state), so the database is the correct
 * layer — Stripe metadata is reserved for scan state.
 */

import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { getDb } from "../../../lib/db";
import { trackInstallation, installationIdOf } from "../../../lib/adoption-track";
// Redirects MUST be built on the public origin, never on `req.url`. Behind
// the box's reverse proxy `req.url` is the INTERNAL origin, and the live
// endpoint answered every install with a 307 to a private 10.x address —
// a dead page for the one customer who just clicked Install.
import { siteUrl } from "../../../lib/site-url";
import { getOAuthConfig, CUSTOMER_COOKIE_NAME } from "../../../lib/customer-session";
import { accountFromToken } from "../../../lib/verified-account";
// CommonJS helper — imported the same way as gluecron-callback.js
import {
  ensureInstallationsTable,
  persistInstallation,
} from "../../../lib/installation-store";
import { githubApi as githubUserApi } from "../../../lib/github-app";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { installationOwnership, identityToLink } = require("../../../lib/installation-claim") as {
  installationOwnership: (o: { userToken: string | null; installationId: string; githubApi: typeof githubUserApi }) => Promise<{ state: "owned" | "not_owned" } | { state: "not_checked"; reason: string }>;
  identityToLink: (o: { ownership: unknown; email: string | null; login: string | null }) => { email: string | null; login: string | null; linked: boolean; why: string };
};

async function getActiveCustomer(): Promise<{ email: string | null; login: string | null; token: string | null }> {
  const status = getOAuthConfig();
  if (!status.ok || !status.config) return { email: null, login: null, token: null };

  const cookieStore = await cookies();
  const token = cookieStore.get(CUSTOMER_COOKIE_NAME)?.value;
  const account = accountFromToken(token, status.config.sessionSecret);
  if (account.state === "signed_out") return { email: null, login: null, token: null };

  // The e-mail is linked only when the provider verified it; the login and the
  // repository token are the GitHub identity and need no e-mail.
  return { email: account.state === "verified" ? account.email : null, login: account.login, token: account.accessToken };
}

async function storeInstallation(
  installationId: string,
  setupAction: string,
  accountLogin: string | null = null
): Promise<void> {
  // Silently skip if DATABASE_URL is not configured — persistence is
  // best-effort at callback time; the user must still land on the success
  // page even if the DB is unreachable.
  if (!process.env.DATABASE_URL) return;

  try {
    const sql = getDb();
    await ensureInstallationsTable();
    const customer = await getActiveCustomer();
    // Tenant scoping: `installation_id` is a claim from an unauthenticated GET.
    // The signed-in customer is linked to it only when GitHub lists that
    // installation for their own OAuth token; otherwise it is stored unlinked
    // and the reason is logged (never silently linked, never silently dropped).
    const ownership = accountLogin
      ? await installationOwnership({ userToken: customer.token, installationId, githubApi: githubUserApi })
      : ({ state: "not_checked", reason: "installation not verified with GitHub" } as const);
    const link = identityToLink({ ownership, email: customer.email, login: customer.login });
    if (!link.linked && (customer.email || customer.login)) console.warn(`[github-callback] installation ${installationId} ${link.why}`);
    await persistInstallation({
      installationId,
      customerEmail: link.email,
      customerLogin: link.login,
      accountLogin,
      setupAction,
      sql,
    });
  } catch (err) {
    // Never block the redirect on persistence failure. Log for visibility.
    const msg = err instanceof Error ? err.message : String(err);
    console.warn("[github-callback] installation persistence failed:", msg);
  }
}

/**
 * Queue a first scan for a fresh installation. NEVER throws and never
 * blocks the redirect — a slow GitHub or a down queue must not turn a
 * successful install into an error page. Failures are logged; the customer
 * still lands on the confirmation page, and their next push scans as usual.
 */
async function startFirstScans(
  installationId: string,
  req: NextRequest,
  verify: (id: string) => Promise<"verified" | "not_verified" | "not_checked">,
): Promise<void> {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { enqueueFirstScans } = require("../../../lib/onboarding") as {
      enqueueFirstScans: (o: unknown) => Promise<{ ok: boolean; queued: unknown[]; skipped: unknown[]; reason?: string }>;
    };
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const { enqueueScan, ensureScanQueueTable } = require("../../../lib/scan-queue-store");
    const { getInstallationToken, githubApi } = await import("../../../lib/github-app");

    const sql = getDb();
    await ensureScanQueueTable(sql);

    const result = await enqueueFirstScans({
      installationId,
      deps: {
        getInstallationToken: (id: string) => getInstallationToken(Number(id)),
        listRepos: async (token: string) => {
          const body = await githubApi("GET", "/installation/repositories?per_page=100", token);
          return (body && (body as { repositories?: unknown[] }).repositories) || [];
        },
        getDefaultBranchSha: async (token: string, fullName: string) => {
          const repo = await githubApi("GET", `/repos/${fullName}`, token) as { default_branch?: string };
          const branch = repo?.default_branch;
          if (!branch) return null;
          const ref = await githubApi("GET", `/repos/${fullName}/commits/${branch}`, token) as { sha?: string };
          return ref?.sha ? { sha: ref.sha, ref: `refs/heads/${branch}` } : null;
        },
        enqueueScan,
        sql,
      },
    });

    if (!result.ok) {
      console.warn("[onboarding] first scan not queued:", result.reason);
    } else {
      console.log(
        `[onboarding] installation ${installationId}: queued ${result.queued.length}, skipped ${result.skipped.length}`,
      );
      // GT-D.1: App install -> first scan. Booked when the first scan is QUEUED
      // for this installation (the worker, which runs it, is outside this
      // path), once per VERIFIED installation (same check as app_install).
      if (result.queued.length > 0) {
        await trackInstallation(req, "app_first_scan", installationId, verify);
      }
    }
    // Deliberate swallow, and the one place in this file it is correct: the
    // customer is mid-redirect on a SUCCESSFUL install. Their App is
    // installed and their next push will scan — turning that into an error
    // page because GitHub was slow would be strictly worse. Logged, never
    // rethrown; the caller has no action to take, so the log IS the surface.
  } catch (err) { // error-ok
    console.warn("[onboarding] first scan failed:", err instanceof Error ? err.message : String(err));
  }
}

/**
 * One GitHub round trip per callback: the verdict for this installation id,
 * wrapped as the `verify` the two bookings take. A malformed id is never sent
 * to GitHub; it is "not_verified" and books nothing.
 */
async function memoVerify(installationId: string) {
  const id = installationIdOf(installationId);
  let verdict: "verified" | "not_verified" | "not_checked" = "not_verified";
  let accountLogin: string | null = null;
  if (id) {
    try {
      // The same one GET /app/installations/{id} as before; it also yields
      // account.login, stored only for a verified installation (GT-F.66).
      const { createAppJwt, githubApi } = await import("../../../lib/github-app");
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { makeInstallationInspector } = require("../../../lib/adoption-ref");
      const got = await makeInstallationInspector({ createAppJwt, githubApi })(id);
      verdict = got.verdict;
      accountLogin = got.verdict === "verified" ? got.accountLogin : null;
    } catch {
      verdict = "not_checked"; // error-ok: booked as "not counted" by trackInstallation
    }
  }
  const verify = async () => verdict;
  return Object.assign(verify, { accountLogin });
}

export async function GET(req: NextRequest) {
  const installationId = req.nextUrl.searchParams.get("installation_id");
  const setupAction = req.nextUrl.searchParams.get("setup_action");

  if (setupAction === "install" && installationId) {
    // GT-D.1: App install, counted once per installation, and only for an
    // installation GitHub confirms exists: this callback is an unauthenticated
    // GET, so `installation_id` is a claim until checked. GitHub is asked once
    // and the answer is shared with the store write and the first-scan booking.
    const verify = await memoVerify(installationId);
    await storeInstallation(installationId, setupAction, verify.accountLogin);
    await trackInstallation(req, "app_install", installationId, verify);
    // Onboarding: queue a scan of their most active repos NOW, so results
    // are waiting when they land. Before this, installing produced nothing
    // until the customer went away, wrote code and pushed it — the one
    // moment they were paying attention delivered no evidence the product
    // works. Best-effort by design; see startFirstScans().
    await startFirstScans(installationId, req, verify);
    return NextResponse.redirect(siteUrl("/github/installed"));
  }

  // Handle uninstall or other actions
  if (setupAction === "update" && installationId) {
    const verify = await memoVerify(installationId);
    await storeInstallation(installationId, setupAction, verify.accountLogin);
    return NextResponse.redirect(siteUrl("/github/installed"));
  }

  // Default: redirect to setup page
  return NextResponse.redirect(siteUrl("/github/setup"));
}
