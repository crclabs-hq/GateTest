# WordPress.org pre-submit check

```bash
gatetest wp-presubmit ./my-plugin               # a plugin directory
gatetest wp-presubmit ./my-plugin.zip --json    # a release zip, machine-readable
gatetest wp-presubmit ./new --prev ./released   # also diff against the previous release
```

Judges a plugin against the review team's published rejection reasons before you submit. Every finding gives `file:line`, the guideline it maps to and the fix. Verdicts are `PASSED`, `ADVISORY`, `BLOCKED`, `NOT CHECKED` (exit 0, 0, 1, 2). A check without measured standing is advisory and never blocks; an unreadable plugin or zip says `NOT CHECKED` with the reason.

| Rejection reason | Rule | Guideline |
|---|---|---|
| No ABSPATH guard | `wp-cert:missing-abspath-guard` | Common Issues: direct file access |
| Unescaped output | `wp-php:xss-echo` | Common Issues: escaping |
| Unauthenticated mutation (nonce, capability) | `wp-php:unauth-state-mutation`, `wp-php:unauth-ajax-mutation` | Common Issues: nonces and permissions |
| SQL from request data | `wp-php:wpdb-sqli` | Common Issues: SQL |
| Non-GPL licence | `wp-cert:license-gpl-compatibility` | Guideline 1 |
| Obfuscated or `eval` code | `wp-presubmit:obfuscated-exec` | Guideline 4 |
| CDN-served JS/CSS | `wp-presubmit:remote-asset` | Guideline 8 |
| Bundled jQuery | `wp-presubmit:bundled-core-library` | Guideline 13 |
| Core load-file include | `wp-presubmit:wp-load-include` | Common Issues |
| Generic function or option name | `wp-presubmit:generic-name` | Common Issues |
| Unsanitised stored input | `wp-presubmit:unsanitized-input` | Common Issues |
| Stable tag, Tested up to, readme | `wp-presubmit:stable-tag-mismatch`, `wp-presubmit:tested-up-to-missing`, `wp-presubmit:readme-missing` | readme.txt handbook |
| Text domain not the slug | `wp-presubmit:text-domain-mismatch` | i18n handbook |

Not covered: trialware (Guideline 5) needs product judgement, not a code pattern, and is left to the reviewer.
Fixtures: `tests/fixtures/wp-presubmit-rejections/` (every reason above) and `tests/fixtures/wp-presubmit-clean/` (the same things done correctly, reports nothing).
