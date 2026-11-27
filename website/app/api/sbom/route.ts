/**
 * GET /api/sbom
 *
 * Returns a CycloneDX 1.4 Software Bill of Materials for the GateTest
 * product itself. Required by US EO 14028 and increasingly demanded by
 * enterprise procurement.
 *
 * The SBOM merges the root package (CLI engine, modules, scripts) with
 * the website package (Next.js app, lib, components). Both lockfiles
 * are walked at request time — no caching, so the answer always
 * reflects the deployed state.
 *
 * Response:
 *   200 application/vnd.cyclonedx+json
 *   {
 *     bomFormat: "CycloneDX",
 *     specVersion: "1.4",
 *     serialNumber: "urn:uuid:<sha>",
 *     version: 1,
 *     metadata: { timestamp, component: { name: "gatetest", version, type: "application" } },
 *     components: [ { name, version, type: "library", purl, licenses } ]
 *   }
 *
 * Failure modes:
 *   503  could not read either package.json (fail closed — never lie
 *        about what we ship)
 *
 * No auth — this is intentionally public. Customers / enterprise buyers
 * MUST be able to verify our supply chain without signing up.
 */

import { NextResponse } from "next/server";
import fs from "fs";
import path from "path";
import crypto from "crypto";

export const dynamic = "force-dynamic";

interface CdxComponent {
  type: "library" | "application";
  name: string;
  version: string;
  purl: string;
  scope?: "required" | "optional" | "excluded";
  hashes?: Array<{ alg: string; content: string }>;
  licenses?: Array<{ license: { id: string } | { name: string } }>;
}

interface CdxBom {
  bomFormat: "CycloneDX";
  specVersion: "1.4";
  serialNumber: string;
  version: number;
  metadata: {
    timestamp: string;
    component: { type: "application"; name: string; version: string };
    tools: Array<{ vendor: string; name: string; version: string }>;
  };
  components: CdxComponent[];
}

function readPkg(absPath: string): Record<string, unknown> | null {
  try {
    return JSON.parse(fs.readFileSync(absPath, "utf8"));
  } catch {
    return null;
  }
}

interface DepRecord {
  name: string;
  version: string;
  scope: "required" | "optional";
  hashes?: Array<{ alg: string; content: string }>;
  license?: string;
}

function parseIntegrity(integrity: unknown): Array<{ alg: string; content: string }> | undefined {
  if (typeof integrity !== "string") return undefined;
  const m = /^(sha512|sha384|sha256|sha1)-([A-Za-z0-9+/=]+)$/.exec(integrity.trim());
  if (!m) return undefined;
  const algMap: Record<string, string> = {
    sha512: "SHA-512",
    sha384: "SHA-384",
    sha256: "SHA-256",
    sha1: "SHA-1",
  };
  return [{ alg: algMap[m[1]], content: Buffer.from(m[2], "base64").toString("hex") }];
}

function collectLockfileDeps(lock: Record<string, unknown> | null): DepRecord[] {
  if (!lock || typeof lock.packages !== "object" || !lock.packages) return [];
  const packages = lock.packages as Record<string, Record<string, unknown>>;
  const out: DepRecord[] = [];
  for (const [pkgPath, meta] of Object.entries(packages)) {
    if (!pkgPath || !meta || typeof meta !== "object" || meta.link === true) continue;
    const idx = pkgPath.lastIndexOf("node_modules/");
    if (idx === -1) continue;
    const inferredName = pkgPath.slice(idx + "node_modules/".length);
    const name = typeof meta.name === "string" && meta.name ? meta.name : inferredName;
    const version = typeof meta.version === "string" ? meta.version.replace(/^[\^~>=<]+/, "") : "";
    if (!name || !version) continue;
    const scope: "required" | "optional" = (meta.dev === true || meta.optional === true) ? "optional" : "required";
    const hashes = parseIntegrity(meta.integrity);
    const license = typeof meta.license === "string" && meta.license.trim() ? meta.license.trim() : undefined;
    out.push({ name, version, scope, hashes, license });
  }
  return out;
}

function collectDeps(pkg: Record<string, unknown> | null): DepRecord[] {
  if (!pkg) return [];
  const out: DepRecord[] = [];
  const required = (pkg.dependencies || {}) as Record<string, string>;
  const dev = (pkg.devDependencies || {}) as Record<string, string>;
  for (const [name, version] of Object.entries(required)) {
    out.push({ name, version: String(version).replace(/^[\^~>=<]+/, ""), scope: "required" });
  }
  for (const [name, version] of Object.entries(dev)) {
    out.push({ name, version: String(version).replace(/^[\^~>=<]+/, ""), scope: "optional" });
  }
  return out;
}

function depToComponent(dep: DepRecord): CdxComponent {
  // PURL spec: pkg:npm/<name>@<version>
  const ns = dep.name.startsWith("@") ? dep.name.split("/")[0] : "";
  const local = dep.name.startsWith("@") ? dep.name.split("/")[1] : dep.name;
  const purl = ns
    ? `pkg:npm/${encodeURIComponent(ns)}/${encodeURIComponent(local)}@${encodeURIComponent(dep.version)}`
    : `pkg:npm/${encodeURIComponent(dep.name)}@${encodeURIComponent(dep.version)}`;
  return {
    type: "library",
    name: dep.name,
    version: dep.version,
    purl,
    scope: dep.scope,
    ...(dep.hashes && dep.hashes.length > 0 ? { hashes: dep.hashes } : {}),
    ...(dep.license ? { licenses: [{ license: { id: dep.license } }] } : {}),
  };
}

export async function GET() {
  // Repo root is two levels up from website/app/api/sbom/route.ts.
  const websiteDir = path.resolve(process.cwd());
  const repoRoot = path.resolve(websiteDir, "..");

  const rootPkg = readPkg(path.join(repoRoot, "package.json"));
  const websitePkg = readPkg(path.join(websiteDir, "package.json"));
  const rootLock = readPkg(path.join(repoRoot, "package-lock.json"));
  const websiteLock = readPkg(path.join(websiteDir, "package-lock.json"));

  if (!rootPkg && !websitePkg) {
    return NextResponse.json(
      { error: "could not read any package.json — SBOM unavailable" },
      { status: 503 },
    );
  }

  // Prefer resolved lockfile graphs (including all transitive dependencies,
  // integrity hashes, and SPDX licenses); fall back to package.json only for a
  // workspace whose lockfile is absent.
  const rootDeps = rootLock ? collectLockfileDeps(rootLock) : collectDeps(rootPkg);
  const websiteDeps = websiteLock ? collectLockfileDeps(websiteLock) : collectDeps(websitePkg);
  const allDeps = [...rootDeps, ...websiteDeps];
  const seen = new Map<string, DepRecord>();
  for (const d of allDeps) {
    const key = `${d.name}@${d.version}`;
    if (!seen.has(key)) {
      seen.set(key, d);
    } else {
      const existing = seen.get(key)!;
      const merged: DepRecord = {
        ...existing,
        scope: (existing.scope === "required" || d.scope === "required") ? "required" : "optional",
        hashes: existing.hashes || d.hashes,
        license: existing.license || d.license,
      };
      seen.set(key, merged);
    }
  }
  const components: CdxComponent[] = Array.from(seen.values()).map(depToComponent);

  const productName = (rootPkg && (rootPkg.name as string)) || "gatetest";
  const productVersion = (rootPkg && (rootPkg.version as string)) || "0.0.0-dev";

  // Deterministic serial number — same content → same UUID. Helps consumers
  // detect "the SBOM hasn't changed since last fetch."
  const hash = crypto.createHash("sha256").update(JSON.stringify(components)).digest("hex");
  const serialNumber = `urn:uuid:${hash.slice(0, 8)}-${hash.slice(8, 12)}-${hash.slice(12, 16)}-${hash.slice(16, 20)}-${hash.slice(20, 32)}`;

  const bom: CdxBom = {
    bomFormat: "CycloneDX",
    specVersion: "1.4",
    serialNumber,
    version: 1,
    metadata: {
      timestamp: new Date().toISOString(),
      component: {
        type: "application",
        name: productName,
        version: productVersion,
      },
      tools: [
        {
          vendor: "GateTest",
          name: "sbom-route",
          version: "1.0.0",
        },
      ],
    },
    components,
  };

  return NextResponse.json(bom, {
    headers: {
      "Content-Type": "application/vnd.cyclonedx+json; charset=utf-8",
      "Cache-Control": "no-store, max-age=0",
      // CORS — let third-party SBOM consumers fetch without proxying.
      "Access-Control-Allow-Origin": "*",
    },
  });
}
