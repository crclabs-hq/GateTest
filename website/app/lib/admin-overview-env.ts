/**
 * The Overview's in-process reads: the env catalogue (secrets, readiness) and
 * which git-host ingress is configured. No database, no network — split from
 * lib/admin-overview.ts (the database reads and the payload) so each module
 * has one job.
 *
 * Was: an in-process call to /api/status, whose body renamed a missing
 * vendor-named key to a neutral label — the page then matched the RAW name
 * against it and a missing AI key read "present" (01-measure.md,
 * admin-overview.ts:269,278 on cb26ff38). The catalogue is read directly and
 * every secret is carried by its console id (catalogueId). Values never leave
 * this module: only "set", "missing" or "placeholder".
 */

import { secretsFromCatalogue, type CatalogueEntry, type SecretProblem, type SecretsFacts } from "./admin-overview-model";

// CommonJS, required relatively: node:test loads this file outside webpack.
// eslint-disable-next-line @typescript-eslint/no-require-imports
const catalogue = require("./env-catalogue") as {
  REQUIRED: Array<{ name: string; why: string }>;
  IMPORTANT: Array<{ name: string; why: string }>;
  ALIASES: Record<string, string[]>;
  isSet: (name: string, env?: Record<string, string | undefined>) => boolean;
  catalogueId: (name: string) => string;
};

function catalogueEntries(): CatalogueEntry[] {
  const row = (tier: CatalogueEntry["tier"]) => (v: { name: string; why: string }) => ({
    name: v.name,
    id: catalogue.catalogueId(v.name),
    tier,
    why: v.why,
  });
  return [...catalogue.REQUIRED.map(row("required")), ...catalogue.IMPORTANT.map(row("important"))];
}

/** set / placeholder / missing for one name, aliases included; the value is never returned. */
export function probeSecret(name: string, env: Record<string, string | undefined> = process.env): "set" | SecretProblem {
  if (catalogue.isSet(name, env)) return "set";
  const names = [name, ...(catalogue.ALIASES[name] ?? [])];
  return names.some((n) => typeof env[n] === "string" && (env[n] as string).trim().length > 0) ? "placeholder" : "missing";
}

/** The Secrets panel's facts. Throws when the catalogue cannot be read; the caller makes that a failed read. */
export function secretsFacts(): SecretsFacts {
  return secretsFromCatalogue(catalogueEntries(), (n) => probeSecret(n));
}

/** Which git hosts can deliver a push: the GitHub App needs all three of its credentials. */
export function gitHostIngress() {
  return {
    gitHubApp: ["GITHUB_WEBHOOK_SECRET", "GATETEST_APP_ID", "GATETEST_PRIVATE_KEY"].every((n) => catalogue.isSet(n)),
    gluecron: catalogue.isSet("GLUECRON_EMITTER_SECRET"),
  };
}
