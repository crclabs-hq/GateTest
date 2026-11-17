# Adversarial Mutator — Nightly Self-Test

_Generated 2026-11-02T03:02:48.308Z_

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
| `src/core/noise-model.js` | 37 | remove-return | `try { return JSON.parse(fs.readFileSync(` → `try { return void JSON.parse(fs.readFile` |
| `src/core/noise-model.js` | 38 | remove-return | `catch { return fallback; }` → `catch { return void fallback; }` |
| `src/core/noise-model.js` | 54 | or-to-and | `for (const key of Object.keys(fps \|\| {})` → `for (const key of Object.keys(fps && {})` |
| `src/modules/api-health.js` | 77 | or-to-and | `const n = (paramName \|\| '').toLowerCase(` → `const n = (paramName && '').toLowerCase(` |
| `src/modules/api-health.js` | 78 | remove-return | `if (/email/.test(n)) return FIXTURE_EMAI` → `if (/email/.test(n)) return void FIXTURE` |
| `src/modules/api-health.js` | 79 | remove-return | `if (/url\|link\|redirect\|callback\|return/.` → `if (/url\|link\|redirect\|callback\|return/.` |
| `website/app/lib/fix-report-comment.js` | 42 | negate-conditional | `if (!Array.isArray(remaining) \|\| remaini` → `if (!Array.isArray(remaining) \|\| remaini` |
| `website/app/lib/fix-report-comment.js` | 43 | remove-return | `return {` → `return void {` |
| `website/app/lib/fix-report-comment.js` | 48 | remove-return | `return {` → `return void {` |
| `website/app/lib/rule-based-fixer-pending/projectroot-history-rel-path.js` | 38 | math-add | `const g = new RegExp(pattern.source, pat` → `const g = new RegExp(pattern.source, pat` |
| `website/app/lib/rule-based-fixer-pending/projectroot-history-rel-path.js` | 39 | remove-return | `return content.replace(g, replacement);` → `return void content.replace(g, replaceme` |
| `website/app/lib/rule-based-fixer-pending/projectroot-history-rel-path.js` | 41 | remove-return | `return content.split(pattern).join(repla` → `return void content.split(pattern).join(` |

## Errors during run

- src/reporters/console-reporter.js:46: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-8ZjZZr/checkout/src/reporters/console-reporter.js:46 /     this.runner.on('suite:start', (data) =>= this._onSuiteStart(data));)
- src/reporters/console-reporter.js:47: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-8ZjZZr/checkout/src/reporters/console-reporter.js:47 /     this.runner.on('module:start', (result) =>= this._onModuleStart(result));)
- src/reporters/console-reporter.js:48: gate run on the mutant failed: the gate exited 1 with no JSON report (/work/gluecron-job-8ZjZZr/checkout/src/reporters/console-reporter.js:48 /     this.runner.on('module:end', (result) =>= this._onModuleEnd(result));)
