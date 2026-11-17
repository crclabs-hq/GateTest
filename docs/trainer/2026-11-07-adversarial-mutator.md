# Adversarial Mutator — Nightly Self-Test

_Generated 2026-11-07T03:04:02.094Z_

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
| `src/core/operator-cli.js` | 55 | remove-return | `if (pkgScriptsCache.has(dir)) return pkg` → `if (pkgScriptsCache.has(dir)) return voi` |
| `src/core/operator-cli.js` | 59 | negate-conditional | `if (pkg && pkg.scripts && typeof pkg.scr` → `if (pkg && pkg.scripts && typeof pkg.scr` |
| `src/core/operator-cli.js` | 62 | remove-return | `return text;` → `return void text;` |
| `src/modules/chaos.js` | 26 | or-to-and | `const chaosConfig = config.getModuleConf` → `const chaosConfig = config.getModuleConf` |
| `src/modules/chaos.js` | 32 | or-to-and | `const baseUrl = process.env.GATETEST_CHA` → `const baseUrl = process.env.GATETEST_CHA` |
| `src/modules/chaos.js` | 33 | or-to-and | `chaosConfig.url \|\|` → `chaosConfig.url &&` |
| `src/reporters/github-annotations-reporter.js` | 34 | negate-conditional | `if (summary && summary.gateStatus === 'B` → `if (summary && summary.gateStatus !== 'B` |
| `src/reporters/github-annotations-reporter.js` | 35 | and-to-or | `const replay = reproduceHint(process.env` → `const replay = reproduceHint(process.env` |
| `website/app/lib/forensic-repo-report.js` | 22 | or-to-and | `const d = scanDate \|\| new Date().toISOSt` → `const d = scanDate && new Date().toISOSt` |
| `website/app/lib/forensic-repo-report.js` | 23 | remove-return | `return `gatetest-reports/forensic-diagno` → `return void `gatetest-reports/forensic-d` |
| `website/app/lib/forensic-repo-report.js` | 36 | negate-conditional | `if (list.length === 0) {` → `if (list.length !== 0) {` |

## Errors during run

- src/reporters/github-annotations-reporter.js:26: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-qcIWEY/checkout/src/reporters/github-annotations-reporter.js:26 /     this.runner.on('suite:end', (summary) =>= this._onSuiteEnd(summary));)
