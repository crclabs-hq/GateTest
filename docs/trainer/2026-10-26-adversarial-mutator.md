# Adversarial Mutator — Nightly Self-Test

_Generated 2026-10-26T03:04:59.670Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 18. Caught: **0**. Holes: **16**. Caught by lint only (form, not behaviour): 1. Invalid (do not parse, not counted): 1.

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/core/memory.js` | 57 | remove-return | `if (!fs.existsSync(file)) return fallbac` → `if (!fs.existsSync(file)) return void fa` |
| `src/core/memory.js` | 58 | remove-return | `return JSON.parse(fs.readFileSync(file, ` → `return void JSON.parse(fs.readFileSync(f` |
| `src/core/memory.js` | 60 | remove-return | `return fallback;` → `return void fallback;` |
| `src/modules/cache-headers.js` | 57 | math-sub | `if (!content.match(/cache-control/i) && ` → `if (!content.match(/cache+control/i) && ` |
| `src/modules/wp-exposed-files.js` | 87 | and-to-or | `const moduleConfig = (config && config.w` → `const moduleConfig = (config \|\| config.w` |
| `src/modules/wp-exposed-files.js` | 89 | and-to-or | `\|\| (config && config.targetUrl)` → `\|\| (config \|\| config.targetUrl)` |
| `src/modules/wp-exposed-files.js` | 90 | and-to-or | `\|\| (config && config.wpUrl);` → `\|\| (config \|\| config.wpUrl);` |
| `website/app/lib/flake-badge.js` | 23 | negate-conditional | `return Boolean(v) && typeof v === 'objec` → `return Boolean(v) && typeof v !== 'objec` |
| `website/app/lib/flake-badge.js` | 24 | negate-conditional | `&& typeof v.rate === 'number' && Number.` → `&& typeof v.rate !== 'number' && Number.` |
| `website/app/lib/flake-badge.js` | 34 | remove-return | `if (!Array.isArray(results)) return null` → `if (!Array.isArray(results)) return void` |
| `website/app/lib/scan-claim-server.ts` | 18 | boundary-gt | `readClaim: (token: string \| undefined, s` → `readClaim: (token: string \| undefined, s` |
| `website/app/lib/scan-claim-server.ts` | 19 | boundary-gt | `createClaimStore: (sql: unknown) => {` → `createClaimStore: (sql: unknown) =>= {` |
| `website/app/lib/scan-claim-server.ts` | 20 | boundary-gt | `save: (claim: Claim, email: string) => P` → `save: (claim: Claim, email: string) =>= ` |

## Caught by lint only (form, not behaviour)

| File | Line | Operator | New error(s) |
| --- | --- | --- | --- |
| `src/modules/cache-headers.js` | 18 | math-add | lint:lint:eslint |
