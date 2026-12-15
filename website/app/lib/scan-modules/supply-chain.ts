/**
 * Supply-chain scan modules: maliciousDeps (#16) and licenses (#17).
 */
import {
  HTTP_TIMEOUT_MS, MAX_CONCURRENT, MAX_DEPS, MODULE_BUDGET_MS, NPM_REGISTRY,
  findFile, mapLimit, parseJsonSafe,
  type ModuleContext, type ModuleOutput, type ModuleRunner,
} from "./types";

async function fetchWithTimeout(url: string, init: RequestInit = {}): Promise<Response> {
  const controller = new AbortController();
  const t = setTimeout(() => controller.abort(), HTTP_TIMEOUT_MS);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(t);
  }
}

const TOP_NPM = [
  "react", "react-dom", "lodash", "axios", "express", "chalk", "commander",
  "debug", "moment", "uuid", "dotenv", "jsonwebtoken", "bcrypt", "bcryptjs",
  "next", "vue", "typescript", "eslint", "prettier", "webpack", "vite",
  "rollup", "tailwindcss", "postcss", "zod", "yup", "dayjs", "date-fns",
  "mongoose", "pg", "mysql2", "redis", "socket.io", "graphql", "apollo-client",
  "stripe", "cors", "helmet", "passport", "body-parser", "cookie-parser",
  "multer", "nodemailer", "sharp", "puppeteer", "playwright", "cypress",
  "jest", "mocha", "vitest",
];

function lev(a: string, b: string): number {
  if (a === b) return 0;
  if (a.length > 40 || b.length > 40) return 999;
  const dp: number[] = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    let prev = dp[0];
    dp[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const tmp = dp[j];
      dp[j] = a[i - 1] === b[j - 1] ? prev : 1 + Math.min(prev, dp[j], dp[j - 1]);
      prev = tmp;
    }
  }
  return dp[b.length];
}

function isTyposquat(name: string): string | null {
  if (name.startsWith("@")) return null;
  for (const top of TOP_NPM) {
    if (name === top) return null;
    if (Math.abs(name.length - top.length) <= 2 && lev(name, top) === 1) return top;
  }
  return null;
}

const SUSPICIOUS_SCRIPT_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "curl | sh", re: /curl[^;\n]*\|\s*(sh|bash|zsh)/i },
  { name: "wget | sh", re: /wget[^;\n]*\|\s*(sh|bash|zsh)/i },
  { name: "eval of remote response", re: /eval\s*\(\s*(require|fetch|http)/ },
  { name: "base64 decode + exec", re: /Buffer\.from\([^)]+,\s*['"]base64['"]\)[\s\S]{0,80}(exec|spawn|eval)/ },
  { name: "child_process.exec on $ENV", re: /child_process[\s\S]{0,60}exec[\s\S]{0,40}process\.env/ },
  { name: "http get + child_process", re: /require\(['"]https?['"]\)[\s\S]{0,200}child_process/ },
  { name: "new Function on remote data", re: /new\s+Function\s*\(\s*(require|await\s+fetch)/ },
];

const LIFECYCLE_HOOKS = ["preinstall", "install", "postinstall", "prepublish", "prepublishOnly", "prepare"];

export const maliciousDeps: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const pkgFile = findFile(ctx, "package.json");
  if (!pkgFile) return { checks: 0, issues: 0, details: [], skipped: "no package.json at repo root" };

  const pkg = parseJsonSafe<{ dependencies?: Record<string, string>; devDependencies?: Record<string, string>; scripts?: Record<string, string> }>(pkgFile.content);
  if (!pkg) return { checks: 1, issues: 1, details: ["package.json: invalid JSON — cannot inspect"] };

  const details: string[] = [];
  let checks = 0;
  let issues = 0;

  for (const name of [...Object.keys(pkg.dependencies ?? {}), ...Object.keys(pkg.devDependencies ?? {})]) {
    checks++;
    const squat = isTyposquat(name);
    if (squat) { issues++; details.push(`package.json: "${name}" is one character away from "${squat}" — possible typosquat`); }
  }

  const scanBody = (label: string, body: string) => {
    checks++;
    for (const p of SUSPICIOUS_SCRIPT_PATTERNS) {
      if (p.re.test(body)) { issues++; details.push(`${label}: matches "${p.name}" — review for supply-chain risk`); }
    }
  };

  const scripts = pkg.scripts ?? {};
  for (const hook of LIFECYCLE_HOOKS) {
    if (scripts[hook]) scanBody(`package.json scripts.${hook}`, scripts[hook]);
  }
  for (const f of ctx.fileContents) {
    if (/(^|\/)(install|postinstall|preinstall|setup)\.(js|cjs|mjs|sh)$/i.test(f.path)) scanBody(f.path, f.content);
  }

  return checks === 0
    ? { checks: 0, issues: 0, details: [], skipped: "no dependencies or lifecycle scripts to inspect" }
    : { checks, issues, details };
};

const COPYLEFT_PATTERNS: ReadonlyArray<{ name: string; re: RegExp }> = [
  { name: "GPL", re: /^GPL($|-)/i },
  { name: "AGPL", re: /^AGPL/i },
  { name: "LGPL", re: /^LGPL/i },
  { name: "SSPL", re: /^SSPL/i },
  { name: "BUSL / Business Source", re: /^BUSL/i },
  { name: "CDDL", re: /^CDDL/i },
  { name: "EPL", re: /^EPL/i },
  { name: "MPL-1", re: /^MPL-1/i },
];

interface NpmPackageLicense {
  license?: string | { type?: string };
  licenses?: { type?: string }[];
  "dist-tags"?: { latest?: string };
  versions?: Record<string, { license?: string | { type?: string } }>;
}

function extractLicense(meta: NpmPackageLicense, pinnedVersion: string): string | null {
  const latest = meta["dist-tags"]?.latest;
  const v = meta.versions?.[pinnedVersion] ?? (latest ? meta.versions?.[latest] : undefined);
  for (const c of [v?.license, meta.license, ...(meta.licenses ?? [])]) {
    if (!c) continue;
    if (typeof c === "string" && c.trim()) return c.trim();
    if (typeof c === "object" && c.type) return c.type.trim();
  }
  return null;
}

async function fetchLicense(name: string, version: string): Promise<string | null> {
  try {
    const res = await fetchWithTimeout(`${NPM_REGISTRY}/${encodeURIComponent(name)}`);
    if (!res.ok) return null;
    return extractLicense((await res.json()) as NpmPackageLicense, version);
  } catch {
    return null;
  }
}

export const licenses: ModuleRunner = async (ctx: ModuleContext): Promise<ModuleOutput> => {
  const pkgFile = findFile(ctx, "package.json");
  if (!pkgFile) return { checks: 0, issues: 0, details: [], skipped: "no package.json at repo root" };

  const pkg = parseJsonSafe<{ license?: string | { type?: string }; dependencies?: Record<string, string>; devDependencies?: Record<string, string> }>(pkgFile.content);
  if (!pkg) return { checks: 1, issues: 1, details: ["package.json: invalid JSON"] };

  const details: string[] = [];
  let checks = 1;
  let issues = 0;

  const ownLicense = typeof pkg.license === "string" ? pkg.license : typeof pkg.license === "object" && pkg.license?.type ? pkg.license.type : null;
  if (!ownLicense) { issues++; details.push('package.json: no top-level "license" field declared'); }

  const allDeps = [...Object.entries(pkg.dependencies ?? {}), ...Object.entries(pkg.devDependencies ?? {})]
    .map(([name, spec]) => {
      const cleaned = spec.replace(/^[\^~>=<\s]+/, "").split(/\s|\|/)[0] || spec;
      return { name, version: /^\d/.test(cleaned) ? cleaned : "latest" };
    })
    .filter((d) => !d.name.startsWith("file:") && !d.name.startsWith("workspace:"));

  await mapLimit(allDeps.slice(0, MAX_DEPS), MAX_CONCURRENT, async (dep) => {
    checks++;
    const lic = await fetchLicense(dep.name, dep.version);
    if (!lic) return;
    const flagged = COPYLEFT_PATTERNS.find((p) => p.re.test(lic))?.name;
    if (flagged) {
      issues++;
      details.push(`${dep.name}@${dep.version}: ${lic} — ${flagged} is copyleft and may require open-sourcing your product`);
    }
  }, Date.now() + MODULE_BUDGET_MS);

  if (allDeps.length > MAX_DEPS) {
    details.push(`package.json: only first ${MAX_DEPS} of ${allDeps.length} dependencies inspected (per-scan cap)`);
  }
  return { checks, issues, details };
};
