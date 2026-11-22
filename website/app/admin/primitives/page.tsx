/**
 * /admin/primitives — the reference page for the console's shared
 * primitives (docs/admin-audit/05-synthesis.md §6, proof 2).
 *
 * Renders every mark and every read state of <Panel> from fixtures, plus one
 * LIVE panel that reads a real admin endpoint through adminFetch — so the
 * Playwright journey (website/e2e/admin-primitives.spec.ts) can answer that
 * endpoint with 200 / 503 / 500 / a dropped connection / silence and watch
 * the same component land in the right state, in White and in Black.
 *
 * Not on the rail: it is a reference for whoever builds the next panel, not
 * an operator screen. Server-gated with the same helper as every admin page.
 */

import { cookies } from "next/headers";
import Link from "next/link";
import { getAdminLoginFromCookiesAsync } from "../../lib/admin-session";
import { ADMIN_READ_TIMEOUT_MS } from "../../lib/admin-fetch";
import { notFound } from "next/navigation";
import { PrimitivesFixture } from "./PrimitivesFixture";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { fixturesVisible } = require("./visible") as { fixturesVisible: (env: Record<string, string | undefined>) => boolean };

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Primitives · Admin",
  robots: { index: false, follow: false },
};

/** `?timeout=` lets the journey prove the timeout branch in seconds, not ten. */
function timeoutFrom(raw: string | string[] | undefined): number {
  const n = Number(Array.isArray(raw) ? raw[0] : raw);
  if (!Number.isFinite(n)) return ADMIN_READ_TIMEOUT_MS;
  return Math.min(ADMIN_READ_TIMEOUT_MS, Math.max(500, Math.round(n)));
}

export default async function AdminPrimitivesPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
}) {
  // A fixture page with a deliberately failed read: never served by a production box.
  if (!fixturesVisible(process.env)) notFound();
  const adminLogin = await getAdminLoginFromCookiesAsync(await cookies());
  if (!adminLogin) {
    return (
      <div className="gt-admin-page">
        <h1>Primitives</h1>
        <p>
          Not signed in as admin. <Link href="/admin">Sign in at /admin</Link> first.
        </p>
      </div>
    );
  }
  const params = await searchParams;
  return <PrimitivesFixture timeoutMs={timeoutFrom(params.timeout)} />;
}
