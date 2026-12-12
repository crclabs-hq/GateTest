# WordPress.org pre-submit check

```bash
gatetest wp-presubmit ./my-plugin               # a plugin directory
gatetest wp-presubmit ./my-plugin.zip --json    # a release zip, machine-readable
gatetest wp-presubmit ./new --prev ./released   # also diff against the previous release
```

Judges a plugin before you submit. Some rules map to a rejection reason the WordPress.org Plugin Handbook publishes (Detailed Plugin Guidelines, Common Issues); others are GateTest's own checks and are labelled that way. Every finding gives `file:line`, the guideline when one is confirmed, and the fix. Verdicts are `PASSED`, `ADVISORY`, `BLOCKED`, `NOT CHECKED` (exit 0, 0, 1, 2). A check without measured standing is advisory and never blocks; an unreadable plugin or zip says `NOT CHECKED` with the reason. When the plugin slug is uncertain (a directory named like a version or `trunk`), the slug-based text-domain check is skipped rather than guessed. A zip is refused as `NOT CHECKED` (never a pass) when it unpacks to more than 100 MB or 5,000 entries (measured on the bytes actually produced, not the sizes the archive declares), or holds a path-traversal, symlink or other non-regular entry. A zip whose listing cannot be read in full, or whose parsed entry count differs from the count the archive reports, or whose attributes are unreadable (some zip64 archives), is also `NOT CHECKED` with the reason.

| Check | Rule | Source |
|---|---|---|
| No ABSPATH guard | `wp-cert:missing-abspath-guard` | Common Issues: allowing direct file access to plugin files |
| Unescaped output | `wp-php:xss-echo` | Common Issues: variables and options must be escaped when echo'd |
| Non-GPL licence | `wp-cert:license-gpl-compatibility` | Guideline 1: plugins must be compatible with the GNU General Public License |
| Unauthenticated mutation, SQL from request data | `wp-php:unauth-state-mutation`, `wp-php:unauth-ajax-mutation`, `wp-php:wpdb-sqli` | GateTest check (not a published guideline) |
| Obfuscated or `eval` code | `wp-presubmit:obfuscated-exec` | Guideline 4: code must be (mostly) human readable |
| Bundled jQuery | `wp-presubmit:bundled-core-library` | Guideline 13: plugins must use WordPress' default libraries |
| Remote JS/CSS (Google Fonts allowed) | `wp-presubmit:remote-asset` | Common Issues: calling files remotely |
| Generic function or option name (writes only) | `wp-presubmit:generic-name` | Common Issues: generic function/class/define/namespace/option names |
| Unsanitised stored input | `wp-presubmit:unsanitized-input` | Common Issues: input data must be sanitized, validated, and escaped on output |
| Wrong or missing Stable tag | `wp-presubmit:stable-tag-mismatch` | Common Issues: incorrect stable tag |
| Missing or incomplete readme | `wp-presubmit:readme-missing` | Common Issues: incomplete readme |
| Text domain not the slug | `wp-presubmit:text-domain-mismatch` | Common Issues: internationalization |
| Core load-file include, missing Tested up to | `wp-presubmit:wp-load-include`, `wp-presubmit:tested-up-to-missing` | GateTest check (not a published guideline) |

Not covered: trialware (Guideline 5) needs product judgement, not a code pattern, and is left to the reviewer.
Fixtures: `tests/fixtures/wp-presubmit-rejections/` (every reason above) and `tests/fixtures/wp-presubmit-clean/` (the same things done correctly, reports nothing).
