/** GATETEST_CONSOLE=1 turns the Mission Control console on. Server-side only; unset or anything else is off. */
export function consoleEnabled(env: Record<string, string | undefined> = process.env): boolean {
  // off-by-default: 2026-11-19 Mission Control is Stage 0: most pillars unbuilt, overview all NOT CHECKED (class c); docs/ops/console.md
  return env.GATETEST_CONSOLE === "1";
}
