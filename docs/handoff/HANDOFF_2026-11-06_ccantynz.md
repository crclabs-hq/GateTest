# Handoff: 2026-11-06, account ccantynz@gmail.com → ccantyusa@gmail.com

Craig switched accounts because usage on ccantynz is close to its limit. Read in this order:
1. This note.
2. [The chat history](CHATLOG_2026-11-05_to_06_ccantynz.md).
3. `docs/handoff/LEDGER.json`, entry `record-session-2026-11-06-handoff`.
4. `docs/ops/blocking-on-craig.json`.

## State at handoff
- Gluecron main was at b8365d03 at handoff. Re-read `/api/platform-status` `commit` before relying on it.
- **Every work branch is pushed.** The only open work branch from this session is `fix/19547-deadcode-retry-fps`, PR 8046, at head b1d45f45.

## Merged 2026-11-05
| PR | What |
|---|---|
| 8039 | Practitioner research (`docs/research/2026-11-05-practitioner-research.md`), with build-plan items GT-F.120 to F.139 |
| 8043 | GT-F.120: long-lived queue-drain service (`scripts/deploy/queue-drain.js`, `gatetest-queue-drain.service`); the tick reports `claimed`; the `vercel.json` files are deleted |
| 8042 | GT-F.121: partial index for queued rows, the `database.oldestTransaction` field in platform-status, and the role's idle-in-transaction timeout |
| 8044 | #19550: an unentitled licensed module that was asked for reads NOT CHECKED (exit 3), never PASSED |
| 8045 | #19547 part A: subdirectory scans use the real repo root (`src/core/repo-root.js`), and MCP `scan_local` defaults to compact output |
| 8052 | Estate keys: issue a complimentary, audited `gtns_` No-Slop key from /admin → API Keys → Estate keys |
| 8053 | noSlop rule 12 `invented-social-proof` (warning) |
| 8049 | `scan_url` reports `page-content` NOT CHECKED for iframe and client-rendered shells and caps the score at 89; inlines same-origin iframes and srcdoc |

## First actions for the next session
1. **PR 8046 (#19547 part B), head b1d45f45.**
   - It was reviewed MERGEABLE on the earlier head f0b17e5a.
   - The re-review of the delta (scanRootIsSubtree now uses `findRepoRoot`) was running a corpus check at handoff, and its report never arrived.
   - Re-review b1d45f45 with an independent reviewer: run the targeted tests, `node scripts/real-world-precision.js` and the quick self-scan. Then check that CI is green on that head and arm auto-merge.
2. **npm release v1.63.0** (`@gatetest/cli` and `@gatetest/mcp-server`), after 8046 merges.
   - Bump the version and update the CLAUDE.md `## VERSION` section.
   - Create the tag. The tag triggers `.gluecron/workflows/publish.yml`.
   - Zoobicon's `npx -y @gatetest/mcp-server` still runs 1.2.1 on cli 1.62.0, and gets none of the 2026-11-05 fixes until this ships.
3. **Tell the Zoobicon session** ("Website builder competitive positioning") when the release is live. Close Gluecron issue #19550 after the reporter verifies it. #19547 can close after part B ships.
4. **Build-plan items to add:**
   - `scan_url` JavaScript rendering in the platform worker;
   - the #19548 slop-signal spec, folded into GT-F.134;
   - `website/app/lib/feedback-escalation.js:30` files issues on the frozen GitHub mirror and should file them on Gluecron;
   - a defect-intake MCP tool;
   - the plugin Stop hook does not run noSlop;
   - GT-F.119 status drift.
5. **Small follow-ups found in review (not blocking):**
   - `page-content-coverage.js`: the cross-origin early return does not cancel the response body.
   - noSlop's "Not checked" summary line should say that testimonials held in JS string literals are not covered.
   - `src/modules/no-slop.js` is about 308 lines, over the 300-line guideline.

## Waiting on Craig
- **Issue Zoobicon's key:**
  1. Go to /admin → API Keys → Estate keys, enter org `zoobicon` and label "Zoobicon production", then click Issue key.
  2. Pass step-up, and copy the `gtns_…` key (it is shown once).
  3. Put `export GATETEST_API_KEY=…` in the shell profile.

  Zoobicon's `.mcp.json` reads `${GATETEST_API_KEY}`; never paste the key into chat.
- **On the box:** run `systemctl enable --now gatetest-queue-drain.service` (from PR 8043). Until then the 2-minute tick is the only driver.
- **DNS:** the TXT record `_vapron-verify.gatetest.io = vapron-verify=5a79e805a72f775bf35dbe5a`. Reported by tallrig-dc on 2026-11-06; gatetest.ai and www.gatetest.ai are already verified on Tallrig.
- **Open decisions:**
  - D-C: the daily AI ceiling.
  - D-O: the display typeface.
  - D-AV: ADR-010 scanner isolation.
  - WAL archiving and a standby.
  - Whether to harden local licensing, given the `.gatetest.json` `owner` path.

## Lessons from this session
- The default Turbopack `next build` is the only check that catches Node built-ins reaching a client bundle; `tsc` and `next build --webpack` passed while CI failed.
- Fixtures captured from live pages need inline `<script>` bodies stripped. Gluecron's merge-time security scan refuses them (`xss-inline-script`).
- `npm run chatlog` without `--transcript` picks the newest transcript on the machine, which can belong to another project. Pass `--transcript`.
