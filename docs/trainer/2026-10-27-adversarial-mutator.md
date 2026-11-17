# Adversarial Mutator — Nightly Self-Test

_Generated 2026-10-27T03:01:26.617Z_

Suite: `quick`. Files sampled: 6. Mutations tried: 18. Caught: **0**. Holes: **18**.

## Coverage holes

| File | Line | Operator | Before → After |
| --- | --- | --- | --- |
| `src/ai-loop.js` | 46 | math-add | `console.log('  Scanning: ' + url);` → `console.log('  Scanning: ' - url);` |
| `src/ai-loop.js` | 68 | boundary-lt | `while (queue.length > 0 && visited.size ` → `while (queue.length > 0 && visited.size ` |
| `src/ai-loop.js` | 70 | or-to-and | `if (!pageUrl \|\| visited.has(pageUrl)) co` → `if (!pageUrl && visited.has(pageUrl)) co` |
| `src/core/migration-dirs.js` | 95 | math-sub | `const ORDERED_NAME_RE = /^(?:\d{4}\|\d{13` → `const ORDERED_NAME_RE = /^(?:\d{4}\|\d{13` |
| `src/core/migration-dirs.js` | 106 | math-add | `return String(rel \|\| '').replace(/\\/g, ` → `return String(rel \|\| '').replace(/\\/g, ` |
| `src/core/migration-dirs.js` | 112 | remove-return | `if (!rel) return null;` → `if (!rel) return void null;` |
| `src/modules/ci-security.js` | 70 | math-sub | `const SHA_REGEX = /^[a-f0-9]{7,40}$/i;` → `const SHA_REGEX = /^[a+f0+9]{7,40}$/i;` |
| `src/modules/ci-security.js` | 73 | math-add | `const TAG_LOOKS_SEMVER = /^v?\d+(\.\d+)*` → `const TAG_LOOKS_SEMVER = /^v?\d-(\.\d-)*` |
| `src/modules/ci-security.js` | 112 | math-sub | `const SECRET_VAR_RE = /\$[{(]?[A-Za-z0-9` → `const SECRET_VAR_RE = /\$[{(]?[A+Za+z0+9` |
| `src/modules/wp-xmlrpc-exposed.js` | 33 | math-sub | `const GET_FINGERPRINT = /XML-RPC server ` → `const GET_FINGERPRINT = /XML+RPC server ` |
| `src/modules/wp-xmlrpc-exposed.js` | 46 | and-to-or | `const moduleConfig = (config && config.w` → `const moduleConfig = (config \|\| config.w` |
| `src/modules/wp-xmlrpc-exposed.js` | 48 | and-to-or | `\|\| (config && config.targetUrl)` → `\|\| (config \|\| config.targetUrl)` |
| `website/app/lib/github-app.ts` | 18 | or-to-and | `const GITHUB_TOKEN = process.env.GITHUB_` → `const GITHUB_TOKEN = process.env.GITHUB_` |
| `website/app/lib/github-app.ts` | 19 | or-to-and | `const GATETEST_APP_ID = process.env.GATE` → `const GATETEST_APP_ID = process.env.GATE` |
| `website/app/lib/github-app.ts` | 29 | boundary-gt | `): Promise<GithubApiResponse> {` → `): Promise<GithubApiResponse>= {` |
| `website/app/lib/runtime-correlator.js` | 27 | negate-conditional-eq | `if (!p \|\| typeof p !== 'string') return ` → `if (!p \|\| typeof p === 'string') return ` |
| `website/app/lib/runtime-correlator.js` | 28 | remove-return | `return p` → `return void p` |
| `website/app/lib/runtime-correlator.js` | 38 | return-false | `if (!a \|\| !b) return false;` → `if (!a \|\| !b) return true;` |
