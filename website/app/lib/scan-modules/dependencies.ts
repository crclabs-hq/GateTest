/**
 * dependencyFreshness module — CVE (OSV.dev) and staleness (>180d, npm registry) scan.
 */

import {
  HTTP_TIMEOUT_MS, MAX_CONCURRENT, MAX_DEPS, MODULE_BUDGET_MS, NPM_REGISTRY,
  findFile, mapLimit, parseJsonSafe,
  type ModuleContext, type ModuleOutput, type ModuleRunner,
} from "./types";

const OSV_API = "https://api.osv.dev/v1/query";
const STALENESS_DAYS = 180;

interface OsvVuln { id: string; summary?: string }
interface NpmMeta { "dist-tags"?: { latest?: string }; time?: Record<string, string> }
interface ParsedDep { name: string; pinnedVersion: string; rawSpec: string }

function parseDeps(obj: Record<string, string>): ParsedDep[] {
  return Object.entries(obj)
    .filter(([, v]) => !/^(?:workspace:|file:|link:|git\+|git:)/.test(v) && !v.includes("://"))
    .map(([name, spec]) => ({ name, pinnedVersion: spec.replace(/^[\^~>=<\s]+/, "").split(/\s|\|/)[0] || spec, rawSpec: spec }))
    .filter((d) => /^\d/.test(d.pinnedVersion));
}

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

async function queryOsv(dep: ParsedDep): Promise<OsvVuln[]> {
  try {
    const res = await fetchWithTimeout(OSV_API, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ package: { name: dep.name, ecosystem: "npm" }, version: dep.pinnedVersion }),
    });
    if (!res.ok) return [];
    return ((await res.json()) as { vulns?: OsvVuln[] }).vulns ?? [];
  } catch {
    return [];
  }
}

async function queryStaleness(dep: ParsedDep): Promise<{ latest: string; daysBehind: number } | null> {
  try {
    const res = await fetchWithTimeout(`${NPM_REGISTRY}/${encodeURIComponent(dep.name)}`);
    if (!res.ok) return null;
    const meta = (await res.json()) as NpmMeta;
    const latest = meta["dist-tags"]?.latest;
    if (!latest) return null;
    const currentAt = meta.time?.[dep.pinnedVersion];
    const latestAt = meta.time?.[latest];
    if (!currentAt || !latestAt) return { latest, daysBehind: 0 };
    const daysBehind = Math.floor((new Date(latestAt).getTime() - new Date(currentAt).getTime()) / 86_400_000);
    return { latest, daysBehind: Math.max(0, daysBehind) };
  } catch {
    return null;
  }
}

export const dependencyFreshness: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const pkgFile = findFile(ctx, "package.json");
  if (!pkgFile) return { checks: 0, issues: 0, details: [], skipped: "no package.json at repo root" };

  const pkg = parseJsonSafe<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(pkgFile.content);
  if (!pkg) return { checks: 1, issues: 1, details: ["package.json: invalid JSON — cannot inspect dependencies"] };

  const allDeps = [...parseDeps(pkg.dependencies ?? {}), ...parseDeps(pkg.devDependencies ?? {})];
  if (allDeps.length === 0) return { checks: 1, issues: 0, details: [] };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  await mapLimit(allDeps.slice(0, MAX_DEPS), MAX_CONCURRENT, async (dep) => {
    checks += 2;
    const [vulns, stale] = await Promise.all([queryOsv(dep), queryStaleness(dep)]);
    for (const v of vulns) {
      issues++;
      details.push(`package.json: ${dep.name}@${dep.pinnedVersion} — ${v.id}${v.summary ? ` — ${v.summary}` : ""}`);
    }
    if (stale && stale.daysBehind > STALENESS_DAYS) {
      issues++;
      details.push(`package.json: ${dep.name}@${dep.pinnedVersion} is ${stale.daysBehind} days behind latest (${stale.latest})`);
    }
  }, Date.now() + MODULE_BUDGET_MS);

  if (allDeps.length > MAX_DEPS) {
    details.push(`package.json: only first ${MAX_DEPS} of ${allDeps.length} dependencies inspected (per-scan cap)`);
  }
  return { checks, issues, details };
};
