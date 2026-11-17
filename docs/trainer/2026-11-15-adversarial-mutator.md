# Adversarial Mutator — Nightly Self-Test

_Generated 2026-11-15T04:09:51.843Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 15. Caught: **0**. Holes: **14**. No verdict: 1.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **gate-runs**: 1 mutant(s) got no gate verdict (errors below), so they are neither caught nor holes

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/core/noise-model.js` | 37 | remove-return | `try { return JSON.parse(fs.readFileSync(` → `try { return void JSON.parse(fs.readFile` |
| `src/core/noise-model.js` | 38 | remove-return | `catch { return fallback; }` → `catch { return void fallback; }` |
| `src/core/noise-model.js` | 54 | or-to-and | `for (const key of Object.keys(fps \|\| {})` → `for (const key of Object.keys(fps && {})` |
| `src/modules/async-iteration.js` | 117 | math-add | `const METHOD_CALL_RE = /\.\s*(reduce\|red` → `const METHOD_CALL_RE = /\.\s*(reduce\|red` |
| `src/modules/async-iteration.js` | 120 | math-sub | `const OK_MARKER_RE = marker('async-itera` → `const OK_MARKER_RE = marker('async-itera` |
| `src/modules/async-iteration.js` | 130 | boundary-gte | `for (let i = before.length - 1; i >= 0; ` → `for (let i = before.length - 1; i > 0; i` |
| `src/reporters/cra-reporter.js` | 27 | remove-return | `return {` → `return void {` |
| `src/reporters/cra-reporter.js` | 29 | or-to-and | `sbom: { status: sbom.status, reason: sbo` → `sbom: { status: sbom.status, reason: sbo` |
| `website/app/lib/repo-tenant-http.ts` | 19 | boundary-gt | `customerOwnsRepo: (o: { sql: unknown; em` → `customerOwnsRepo: (o: { sql: unknown; em` |
| `website/app/lib/repo-tenant-http.ts` | 24 | boundary-gt | `const refuse = (status: number, error: s` → `const refuse = (status: number, error: s` |
| `website/app/lib/repo-tenant-http.ts` | 29 | boundary-gt | `export async function requireRepoTenant(` → `export async function requireRepoTenant(` |

## Errors during run

- src/reporters/cra-reporter.js:39: gate run on the mutant failed: the gate exited 1 with no JSON report (/ci-work/gluecron-run-RZvEuD/checkout/src/reporters/cra-reporter.js:39 /     this.runner.on('suite:end', (summary) =>= this._onSuiteEnd(summary));)
