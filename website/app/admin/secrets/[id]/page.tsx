/**
 * /admin/secrets/:id — one secret, by its console id
 * (docs/admin-audit/05-synthesis.md §1 "A list and its entities share one
 * root"; §6 proof 3: "AI key unset → Next action links
 * /admin/secrets/AI_API_KEY").
 *
 * The id is the catalogue id (env-catalogue.js catalogueId): a vendor-named
 * variable is linked under a neutral id, and nameForCatalogueId resolves it
 * back to the variable the env file holds. The page is the secrets panel with
 * that row focused and marked — the same table, the same actions, the same
 * server-side admin gate as /admin/secrets. An id that is not a variable
 * name at all is a 404; a well-formed name the panel does not list says so.
 */

import { cookies } from "next/headers";
import Link from "next/link";
import { notFound } from "next/navigation";
import { getAdminLoginFromCookiesAsync } from "../../../lib/admin-session";
import SecretsPanel from "../SecretsPanel";
import "../secrets.css";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { nameForCatalogueId } = require("../../../lib/env-catalogue") as { nameForCatalogueId: (id: string) => string };
// The store's own name rule (one definition): anything else is not a secret id.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { NAME_RE } = require("../../../lib/secrets/reserved") as { NAME_RE: RegExp };

export const dynamic = "force-dynamic";

export const metadata = {
  title: "Secret · Admin",
  robots: { index: false, follow: false },
};

function decodeId(raw: string): string | null {
  try {
    const id = decodeURIComponent(raw);
    return NAME_RE.test(id) ? id : null;
  } catch {
    return null; // error-ok — a malformed escape is not an id; the caller 404s
  }
}

export default async function AdminSecretPage({ params }: { params: Promise<{ id: string }> }) {
  const id = decodeId((await params).id);
  if (!id) notFound();
  const adminLogin = await getAdminLoginFromCookiesAsync(await cookies());
  if (!adminLogin) {
    return (
      <div className="gs-wrap gt-scr">
        <h1 className="gs-title">Secrets</h1>
        <p className="gs-sub">
          Not signed in as admin.{" "}
          <Link href="/admin" className="gs-link">
            Sign in at /admin
          </Link>{" "}
          first.
        </p>
      </div>
    );
  }
  return <SecretsPanel focus={{ id, name: nameForCatalogueId(id) }} />;
}
