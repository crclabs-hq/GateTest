# Patch SLA (GT-S.18, ADR-015 section 4, Doctrine 15)

Clocks: Node security releases 7 days, Postgres minors 72 h. `/api/platform-status` `patch` and
`gatetest --doctor` report `daysBehind` per component, from one module (`src/core/patch-sla.js`).

States: `ok`, `behind` (older than the floor, inside the clock), `breach` (past the clock),
`not_checked`. A missing, unreadable, malformed, future-dated or more-than-48-hour-old
`data/patch-floors.json`, an unreadable `server_version`, or a Postgres major that differs from the
floor's reads `not_checked`, never `ok`.

## The floors file

`node scripts/generate-patch-floors.js` fetches `https://nodejs.org/dist/index.json` and
`https://www.postgresql.org/versions.rss` through the guarded fetch and writes
`data/patch-floors.json`. If either source fails it writes nothing and exits 1 ("not checked").
The line and major it follows are `NODE_MAJOR` and `POSTGRES_MAJOR` in `src/core/patch-sla.js`:
change them in the same PR as the Dockerfile or the database major.

The Merjax workflow `.gluecron/workflows/patch-floors.yml` runs it on dispatch into a scratch
file and fails visibly on not checked. It has NO cron yet: the scheduled-run ceiling
(`tests/estate-probe-workflow.test.js`, 60 a day, now 59.1) leaves no room for a nightly one, so
the nightly cadence needs the owner's call on that ceiling or the box timer below. It cannot
commit the result either (no workflow in this repo commits to `main`).

## Manual step until the box refreshes the file by itself

The floors file goes stale after 48 hours, and then the block reads `not_checked` (by design).
Until a box timer or a commit-back flow exists, refresh it by hand and merge the PR:

1. `node scripts/generate-patch-floors.js`
2. Commit `data/patch-floors.json` on a branch, open the PR on Merjax.

The box runs `gatetest-patch-floors.timer` (`scripts/deploy/systemd/`, daily 03:17) for this: the
timer writes `/var/lib/gatetest/patch-floors.json`, outside the git tree, and the web unit sets
`GATETEST_PATCH_FLOORS` to that path (the reader takes it first; install steps in
`scripts/deploy/systemd/README.md`). Installing the pair on the box needs root and is a post-merge step.
