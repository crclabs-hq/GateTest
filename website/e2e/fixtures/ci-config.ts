/**
 * The pure decisions behind website/playwright.config.ts — which server to
 * start, how long to wait for it, how many workers, which reporters — kept
 * apart from the config so tests/e2e-ci-config.test.js can pin each one with
 * a control pair. The config imports these; nothing else decides them.
 *
 * Locally (no CI) the config keeps `next dev`, which compiles each page on
 * its first request. On CI (`CI` set, or `E2E_SERVER=start` anywhere) it
 * serves the PRODUCTION build the job made beforehand with `next start`:
 * measured 2026-10-24, `next dev` reached 12.7 GB RSS compiling the admin
 * routes and was OOM-killed mid-matrix, and its cold compile of `/` missed
 * the 120 s server timeout; `next start` answered its first 200 in 1.8 s.
 */
import type { ReporterDescription } from "@playwright/test";

export type ServerMode = "dev" | "start";

/** The variables read: CI, E2E_SERVER, E2E_WORKERS, E2E_HTML_REPORT (process.env, or a literal in a test). */
export type CiEnv = { readonly [name: string]: string | undefined };

const isCi = (env: CiEnv): boolean => !!env.CI;

/** `dev` locally, `start` on CI; E2E_SERVER names either explicitly. Anything else is a mistake, not a default. */
export function serverModeFrom(env: CiEnv): ServerMode {
  const explicit = env.E2E_SERVER;
  if (explicit === undefined || explicit === "") return isCi(env) ? "start" : "dev";
  if (explicit === "dev" || explicit === "start") return explicit;
  throw new Error(`E2E_SERVER must be "dev" or "start", got ${JSON.stringify(explicit)}`);
}

/** The command that serves the site on `port` for the mode. `start` needs a prior \`npm run build\` with the same e2e env. */
export function serverCommand(mode: ServerMode, port: number): string {
  return mode === "start" ? `npm run start -- --port ${port}` : `npm run dev -- --port ${port}`;
}

/**
 * How long the config waits for the first answer. A cold `next dev` compiles
 * `/` on request (75 s measured on a loaded 4-core box); `next start` served
 * its first 200 in 1.8 s, so a minute is thirty times that and still fails a
 * server that is not coming up rather than waiting a run out.
 */
export function serverTimeoutMs(mode: ServerMode): number {
  return mode === "start" ? 60_000 : 120_000;
}

/**
 * Workers: E2E_WORKERS when set (a positive integer — the e2e.yml job passes
 * 2 so the matrix fits its budget), else 1 on CI and Playwright's own default
 * locally. A value that is not a positive integer throws: a typo must not
 * silently run the matrix serially or with Playwright's guess.
 */
export function workersFrom(env: CiEnv): number | undefined {
  const raw = env.E2E_WORKERS;
  if (raw === undefined || raw === "") return isCi(env) ? 1 : undefined;
  if (!/^[1-9]\d*$/.test(raw)) throw new Error(`E2E_WORKERS must be a positive integer, got ${JSON.stringify(raw)}`);
  return Number(raw);
}

/** Reporters: `line` on CI (plus `html` only when E2E_HTML_REPORT=1, never opened); `html` locally, as before. */
export function reporterFrom(env: CiEnv): ReporterDescription[] {
  if (!isCi(env)) return [["html"]];
  const reporters: ReporterDescription[] = [["line"]];
  if (env.E2E_HTML_REPORT === "1") reporters.push(["html", { open: "never" }]);
  return reporters;
}
