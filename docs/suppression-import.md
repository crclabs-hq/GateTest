# Importing Snyk, Semgrep and Sonar suppressions (GT-C.25)

`gatetest import-suppressions [--dry-run] [--json] [--expires-days N]` reads `.snyk`,
`.semgrepignore` and the Sonar suppressions in `sonar-project.properties` and writes each
one as an **expiring** mute. Nothing it imports is permanent.

## The mute form

A `.gatetestignore` line may end with `until=YYYY-MM-DD` (inclusive, UTC) and an optional
`reason="..."` (grammar and parser: `src/core/ignore-file.js`):

```
docs/** until=2027-03-13 reason="semgrepignore /docs (imported 2026-12-13)"
secrets@src/fixtures/** until=2027-03-13 reason="sonar multicriteria e1: javascript:S2068 (imported 2026-12-13)"
```

Once the day has passed the line stops muting, the finding is reported again, and the
report says `mute expired on <date>` (it is never dropped silently). An unreadable date
mutes nothing and is reported as a warning. A line with no `until` never expires, so
existing files keep working.

## Which date a line gets

| Source entry | Where it lands | Expiry |
|---|---|---|
| Snyk CVE/GHSA ignore with `expires` and a package path | `.gatetest/accepted-risks.json` | the Snyk date |
| Snyk CVE/GHSA ignore with `expires`, no package path | `cve-feed:advisory:<id> until=...` | the Snyk date |
| Snyk ignore with no `expires`, `exclude` globs | `.gatetestignore` | import day + N |
| `.semgrepignore` globs | `.gatetestignore` | import day + N |
| `sonar.exclusions`, `sonar.issue.ignore.multicriteria` | `.gatetestignore` | import day + N |

`N` is `--expires-days` (default 90, a whole number from 1 to 365; larger is capped and
the output says so; anything else exits 2 and imports nothing). A Snyk ignore that has
already expired, Snyk-only advisory ids, negated or directive patterns and unmapped Sonar
rules are listed as NOT CHECKED with the reason. `NOSONAR` comments are honoured in place.

## Edge rules

- **`--help`** (or `-h`) prints usage and exits 0; it never reads or writes anything.
- **Snyk dates, one rule (UTC).** `expires` is read as an instant (a bare date, or a time with
  no zone, is UTC) and `until` is its UTC date. Because a mute lasts through the whole `until`
  day, an instant later than midnight UTC maps to the day before, so a mute never outlasts the
  source's date. Midnight UTC (how Snyk writes a picked date) and a bare date map to that
  date. A Snyk date more than 365 days out is capped at import day + 365, as for every other
  source, and the line's reason says so.
- **An unreadable Snyk date** (`garbage`, `2026-02-30`, a time of `25:00`) is not imported. It
  is listed as `NOT CHECKED [.snyk] <id> (path ...)` and the finding stays visible.
- **Several Snyk paths.** Every path of every entry is imported on its own package (the last
  `>` segment, without a `@version`, matching the cve-feed finding id). When two paths resolve
  to the same package or the same advisory-wide line, the EARLIER expiry is kept and the
  repeated path is listed as NOT CHECKED with that reason.
- **`**/` matches zero directories** in `.gatetestignore` globs, as in gitignore: `**/x/**`
  mutes `x/a.js` at the repository root and `**/*.min.js` mutes `app.min.js`. Only a whole
  `**` segment followed by `/` does this (`a**/b` does not), and a glob with more than six
  such segments is refused with a warning.

## Re-running

An entry whose target is already in `.gatetestignore` is neither duplicated nor extended:
the output prints it as `KEPT <target>` with its state (expires, expired, no expiry). To
renew a mute, edit its `until=` by hand, in a reviewed change.
