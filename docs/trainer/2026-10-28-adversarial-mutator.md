# Adversarial Mutator — Nightly Self-Test

_Generated 2026-10-28T03:03:09.164Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 18. Caught: **0**. Holes: **15**. No verdict: 3.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **gate-runs**: 3 mutant(s) got no gate verdict (errors below), so they are neither caught nor holes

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
| `website/app/lib/gate-verdict.js` | 69 | remove-return | `return cutStatusOf(scanResult && scanRes` → `return void cutStatusOf(scanResult && sc` |
| `website/app/lib/gate-verdict.js` | 83 | negate-conditional | `return typeof (scanResult && scanResult.` → `return typeof (scanResult && scanResult.` |
| `website/app/lib/gate-verdict.js` | 95 | remove-return | `if (!isEngineFallback(scanResult)) retur` → `if (!isEngineFallback(scanResult)) retur` |
| `website/app/lib/runtime-correlator.js` | 27 | negate-conditional-eq | `if (!p \|\| typeof p !== 'string') return ` → `if (!p \|\| typeof p === 'string') return ` |
| `website/app/lib/runtime-correlator.js` | 28 | remove-return | `return p` → `return void p` |
| `website/app/lib/runtime-correlator.js` | 38 | return-false | `if (!a \|\| !b) return false;` → `if (!a \|\| !b) return true;` |

## Errors during run

- src/reporters/ci-summary-reporter.js:32: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-EN4BoA/checkout/src/reporters/ci-summary-reporter.js:32 /     this.runner.on('module:end', (r) =>= this._record(r));)
- src/reporters/ci-summary-reporter.js:33: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-EN4BoA/checkout/src/reporters/ci-summary-reporter.js:33 /     this.runner.on('module:skip', (r) =>= this._record(r));)
- src/reporters/ci-summary-reporter.js:34: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-EN4BoA/checkout/src/reporters/ci-summary-reporter.js:34 /     this.runner.on('suite:end', (s) =>= this._onSuiteEnd(s));)
