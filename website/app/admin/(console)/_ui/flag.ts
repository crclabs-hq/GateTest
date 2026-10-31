/** GATETEST_CONSOLE=1 turns the Mission Control console on. Server-side only; unset or anything else is off. */
export function consoleEnabled(env: Record<string, string | undefined> = process.env): boolean {
  return env.GATETEST_CONSOLE === "1";
}
