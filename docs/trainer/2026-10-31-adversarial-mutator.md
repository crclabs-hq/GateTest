# Adversarial Mutator — Nightly Self-Test

_Generated 2026-10-31T03:02:17.770Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 12. Caught: **0**. Holes: **11**. No verdict: 1.

## NOT CHECKED

This report is not a clean result. What was not checked, and why:

- **gate-runs**: 1 mutant(s) got no gate verdict (errors below), so they are neither caught nor holes

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/core/module-resolution.js` | 24 | negate-conditional | `const mainField = (typeof pkg.module ===` → `const mainField = (typeof pkg.module !==` |
| `src/core/module-resolution.js` | 25 | negate-conditional | `\|\| (typeof pkg.main === 'string' && pkg.` → `\|\| (typeof pkg.main !== 'string' && pkg.` |
| `src/core/module-resolution.js` | 26 | or-to-and | `\|\| null;` → `&& null;` |
| `src/modules/ci-security.js` | 70 | math-sub | `const SHA_REGEX = /^[a-f0-9]{7,40}$/i;` → `const SHA_REGEX = /^[a+f0+9]{7,40}$/i;` |
| `src/modules/ci-security.js` | 73 | math-add | `const TAG_LOOKS_SEMVER = /^v?\d+(\.\d+)*` → `const TAG_LOOKS_SEMVER = /^v?\d-(\.\d-)*` |
| `src/modules/ci-security.js` | 112 | math-sub | `const SECRET_VAR_RE = /\$[{(]?[A-Za-z0-9` → `const SECRET_VAR_RE = /\$[{(]?[A+Za+z0+9` |
| `src/reporters/github-annotations-reporter.js` | 34 | negate-conditional | `if (summary && summary.gateStatus === 'B` → `if (summary && summary.gateStatus !== 'B` |
| `src/reporters/github-annotations-reporter.js` | 35 | and-to-or | `const replay = reproduceHint(process.env` → `const replay = reproduceHint(process.env` |

## Errors during run

- src/reporters/github-annotations-reporter.js:26: gate run on the mutant failed: the gate exited 1 with no JSON report (/ci-work/gluecron-run-kN7WBS/checkout/src/reporters/github-annotations-reporter.js:26 /     this.runner.on('suite:end', (summary) =>= this._onSuiteEnd(summary));)
