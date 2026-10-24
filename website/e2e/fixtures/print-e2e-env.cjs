#!/usr/bin/env node
'use strict';
/**
 * Prints the fixture server env (e2e-env.ts, the one definition) as shell
 * `export` lines, for the production build that precedes `next start`:
 * NEXT_PUBLIC_* values are inlined at build time, so the build must see the
 * same values the server runs with.
 *
 *   cd website && eval "$(node e2e/fixtures/print-e2e-env.cjs 3000)" && npm run build
 *
 * Never prints the admin password: that is minted by playwright.config.ts
 * for the run and reaches the server through webServer.env only.
 */
const port = Number(process.argv[2] || process.env.PLAYWRIGHT_PORT || 3000);
if (!Number.isInteger(port) || port <= 0) {
  console.error(`print-e2e-env: port must be a positive integer, got ${JSON.stringify(process.argv[2] || process.env.PLAYWRIGHT_PORT)}`);
  process.exit(2);
}
// eslint-disable-next-line @typescript-eslint/no-require-imports -- a CLI; Node strips the types itself
const { e2eServerEnv } = require('./e2e-env.ts');
const env = e2eServerEnv(process.env.BASE_URL || `http://localhost:${port}`, port);
for (const [key, value] of Object.entries(env)) {
  if (value.includes("'")) throw new Error(`print-e2e-env: ${key} holds a quote and cannot be exported safely`);
  process.stdout.write(`export ${key}='${value}'\n`);
}
