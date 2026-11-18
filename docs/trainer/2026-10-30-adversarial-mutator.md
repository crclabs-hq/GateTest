# Adversarial Mutator — Nightly Self-Test

_Generated 2026-10-30T03:27:02.684Z_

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
| `src/core/migration-dirs.js` | 95 | math-sub | `const ORDERED_NAME_RE = /^(?:\d{4}\|\d{13` → `const ORDERED_NAME_RE = /^(?:\d{4}\|\d{13` |
| `src/core/migration-dirs.js` | 106 | math-add | `return String(rel \|\| '').replace(/\\/g, ` → `return String(rel \|\| '').replace(/\\/g, ` |
| `src/core/migration-dirs.js` | 112 | remove-return | `if (!rel) return null;` → `if (!rel) return void null;` |
| `src/modules/chaos.js` | 25 | or-to-and | `const chaosConfig = config.getModuleConf` → `const chaosConfig = config.getModuleConf` |
| `src/modules/chaos.js` | 31 | or-to-and | `const baseUrl = process.env.GATETEST_CHA` → `const baseUrl = process.env.GATETEST_CHA` |
| `src/modules/chaos.js` | 32 | or-to-and | `chaosConfig.url \|\|` → `chaosConfig.url &&` |
| `src/reporters/compliance-reporter.js` | 46 | and-to-or | `signed: Boolean(signature && signature.s` → `signed: Boolean(signature \|\| signature.s` |
| `src/reporters/compliance-reporter.js` | 47 | and-to-or | `keyId: signature && signature.keyId,` → `keyId: signature \|\| signature.keyId,` |
| `website/app/lib/sales-pause.js` | 23 | math-add | `'Paid plans are not on sale yet — we are` → `'Paid plans are not on sale yet — we are` |
| `website/app/lib/sales-pause.js` | 50 | negate-conditional-eq | `return String(env.GATETEST_SALES_PAUSED ` → `return String(env.GATETEST_SALES_PAUSED ` |
| `website/app/lib/sales-pause.js` | 55 | remove-return | `return { error: SALES_PAUSED_MESSAGE, co` → `return void { error: SALES_PAUSED_MESSAG` |

## Errors during run

- src/reporters/compliance-reporter.js:23: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-fEMrBN/checkout/src/reporters/compliance-reporter.js:23 /     this.runner.on('suite:end', (summary) =>= this._onSuiteEnd(summary));)
