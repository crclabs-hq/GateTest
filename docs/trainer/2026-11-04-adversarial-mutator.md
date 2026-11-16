# Adversarial Mutator — Nightly Self-Test

_Generated 2026-11-04T03:04:08.976Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 15. Caught: **0**. Holes: **11**. Invalid (do not parse, not counted): 3. No verdict: 1.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **gate-runs**: 1 mutant(s) got no gate verdict (errors below), so they are neither caught nor holes

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/reporters/github-annotations-reporter.js` | 34 | negate-conditional | `if (summary && summary.gateStatus === 'B` → `if (summary && summary.gateStatus !== 'B` |
| `src/reporters/github-annotations-reporter.js` | 35 | and-to-or | `const replay = reproduceHint(process.env` → `const replay = reproduceHint(process.env` |
| `website/app/lib/flake-badge.js` | 23 | negate-conditional | `return Boolean(v) && typeof v === 'objec` → `return Boolean(v) && typeof v !== 'objec` |
| `website/app/lib/flake-badge.js` | 24 | negate-conditional | `&& typeof v.rate === 'number' && Number.` → `&& typeof v.rate !== 'number' && Number.` |
| `website/app/lib/flake-badge.js` | 34 | remove-return | `if (!Array.isArray(results)) return null` → `if (!Array.isArray(results)) return void` |
| `website/app/lib/runtime-correlator.js` | 27 | negate-conditional-eq | `if (!p \|\| typeof p !== 'string') return ` → `if (!p \|\| typeof p === 'string') return ` |
| `website/app/lib/runtime-correlator.js` | 28 | remove-return | `return p` → `return void p` |
| `website/app/lib/runtime-correlator.js` | 38 | return-false | `if (!a \|\| !b) return false;` → `if (!a \|\| !b) return true;` |

## Errors during run

- src/reporters/github-annotations-reporter.js:26: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-kz81Fr/checkout/src/reporters/github-annotations-reporter.js:26 /     this.runner.on('suite:end', (summary) =>= this._onSuiteEnd(summary));)
