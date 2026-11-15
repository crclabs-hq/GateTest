# Adversarial Mutator — Nightly Self-Test

_Generated 2026-11-09T03:04:06.854Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 18. Caught: **0**. Holes: **18**.

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/core/operator-cli.js` | 55 | remove-return | `if (pkgScriptsCache.has(dir)) return pkg` → `if (pkgScriptsCache.has(dir)) return voi` |
| `src/core/operator-cli.js` | 59 | negate-conditional | `if (pkg && pkg.scripts && typeof pkg.scr` → `if (pkg && pkg.scripts && typeof pkg.scr` |
| `src/core/operator-cli.js` | 62 | remove-return | `return text;` → `return void text;` |
| `src/modules/ci-param-validator.js` | 41 | math-sub | `const indent  = line.length - trimmed.le` → `const indent  = line.length + trimmed.le` |
| `src/modules/ci-param-validator.js` | 49 | and-to-or | `if (inOnSection && /workflow_call\s*:/.t` → `if (inOnSection \|\| /workflow_call\s*:/.t` |
| `src/modules/ci-param-validator.js` | 52 | and-to-or | `if (inWorkflowCall && /^inputs\s*:/.test` → `if (inWorkflowCall \|\| /^inputs\s*:/.test` |
| `src/reporters/gitlab-reporter.js` | 28 | remove-return | `function sha(s) { return crypto.createHa` → `function sha(s) { return void crypto.cre` |
| `src/reporters/gitlab-reporter.js` | 32 | remove-return | `return Boolean(meta && meta.securitySeve` → `return void Boolean(meta && meta.securit` |
| `src/reporters/gitlab-reporter.js` | 41 | and-to-or | `const threshold = summary && summary.con` → `const threshold = summary \|\| summary.con` |
| `website/app/lib/fp-trend.js` | 37 | remove-return | `if (!timestamp) return null;` → `if (!timestamp) return void null;` |
| `website/app/lib/fp-trend.js` | 38 | negate-conditional | `const t = typeof timestamp === 'number' ` → `const t = typeof timestamp !== 'number' ` |
| `website/app/lib/fp-trend.js` | 39 | remove-return | `if (Number.isNaN(t)) return null;` → `if (Number.isNaN(t)) return void null;` |
| `website/app/lib/rule-based-fixer-loader.js` | 48 | or-to-and | `const raw = (envVar \|\| process.env.GATET` → `const raw = (envVar && process.env.GATET` |
| `website/app/lib/rule-based-fixer-loader.js` | 49 | remove-return | `if (!raw) return { enabled: false, allow` → `if (!raw) return void { enabled: false, ` |
| `website/app/lib/rule-based-fixer-loader.js` | 50 | negate-conditional | `if (raw === '0' \|\| raw.toLowerCase() ===` → `if (raw !== '0' \|\| raw.toLowerCase() !==` |
