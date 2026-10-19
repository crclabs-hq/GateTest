# Design: chat history ships with every handoff (GateTest port)

Craig, 2026-10-19: *"chat history should always be included for context"* —
and, in the GateTest session the same day, on porting it here: *"yes this goes
without saying in the name of greatness."*

This is the GateTest adaptation of the design first written and spiked in
Tallrig (`docs/plans/HANDOFF_CHATLOG_DESIGN_2026-10-19.md` in
`ccantynz/tallrig`, with `scripts/lib/chatlog.ts`, `scripts/chatlog.ts`,
`scripts/chatlog.test.ts`). The architecture, the two transcript dialects, the
trimming rules and the pairing invariant are Tallrig's; what changes here is
the runtime (plain CommonJS Node, no bun, no TypeScript, no new dependency),
the places it plugs into, and the redaction source, which is where this port
deliberately goes further than the original.

## The problem

A handoff has two halves. The state half is engineered: `docs/handoff/LEDGER.json`
is schema-validated by `tests/handoff-ledger.test.js`, and
`docs/handoff/ACCOUNT_HANDOFF.md` says what is bound to an account. The
conversation half is not: nothing carries the decisions, their order or Craig's
exact words, so the next account re-derives them by grepping — the token burn
the rule exists to stop. A convention people must remember is the class of bug
this repo's doctrine #1 names; the fix is a generator plus a check that fails.

## Architecture (three layers, as in Tallrig)

| Layer | Tallrig | GateTest |
|---|---|---|
| Core, pure, no I/O | `scripts/lib/chatlog.ts` | `scripts/lib/chatlog.js` |
| CLI | `bun run chatlog` | `npm run chatlog` (`scripts/chatlog.js`) |
| Enforcement | `scripts/chatlog.test.ts` in the Rule-1 gate | `tests/chatlog.test.js`, run by `node scripts/run-tests.js` (so by `npm test`, CI and the Gluecron `ci.yml` gate) |

Core exports: `parseTranscript`, `extractUserText`, `redactSecrets`,
`trimToOpening`, `renderChatlog`, `chatlogFilename`, `handoffChatlogProblems`.
Nothing is patched into the ledger or its schema; the chat log is a sibling
artifact joined to the rest only by the directory convention.

## Data model and format

`ChatEvent { kind: "user" | "claude", at: ISO-8601, text }`. Output is
markdown at `docs/handoff/CHATLOG_<start>_to_<end>_<account>.md`: a header
(account, date range, session id(s), generation rules) then
`### Craig — <time>Z` / `### Claude — <time>Z` entries in timestamp order.

- User messages are verbatim, capped at 6,000 characters (a paste is data).
- Claude replies are cut to ~700 characters at a line or sentence boundary
  (`--max-claude`).
- Dropped: tool calls, tool results, thinking, harness envelopes
  (`<system-reminder>`, `<task-notification>`, `<cross-session-message>`,
  local-command echoes, hook feedback, context-continuation summaries,
  `isMeta` and sidechain entries).
- Two dialects, detected not configured: a CLI session's replies are its text
  blocks; a project-thread session's user-visible replies are only its
  `reply`/`post_message` tool calls, so when any exist text blocks are
  dropped. Back-to-back Claude blocks within 120 s coalesce.
- A torn final JSONL line (a live transcript) is skipped.

GateTest-specific parsing note: Claude Code transcripts here carry many
user-role entries that no human typed; they are filtered per text item and by
the transcript's own `isMeta` flag, and an embedded `<system-reminder>` block
inside a real message is stripped rather than discarding the message.

## Mapping onto GateTest

| Need | Here |
|---|---|
| State register | `docs/handoff/LEDGER.json` (no current-account field exists in its schema, so `--account` is a **required** flag; if the ledger ever gains `accounts.current` the CLI reads it) |
| Handoff doctrine | `docs/handoff/ACCOUNT_HANDOFF.md` gets the rule, an outgoing item and an incoming step |
| Gate | `tests/chatlog.test.js` beside `tests/handoff-ledger.test.js`; run with `node scripts/run-tests.js --timeout 60000 tests/chatlog.test.js` |
| Command | `"chatlog": "node scripts/chatlog.js"` in `package.json` |
| Session end | one line in CLAUDE.md "At the END of every session" |
| Where it lands | `docs/handoff/` — one directory holds the whole handoff |

The pairing invariant: every `docs/handoff/HANDOFF_*.md` must link at least one
`CHATLOG_*.md` that exists, and every `CHATLOG_*` link must resolve. Today no
`HANDOFF_*.md` exists in this repo (the ledger is the handoff), so the check on
the real directory is vacuous; the test therefore proves it both ways against
temp-directory fixtures (a good pair passes, an unpaired note and a dangling
link fail), and the real-directory run keeps it armed for the day one appears.

## Secret redaction (where this port goes further)

Tallrig reuses `SHAPES` from `scripts/lib/secret-shapes.ts`. GateTest has no
such shared list. Its token shapes live inside `SecretsModule`'s constructor
(`this.patterns`, `src/modules/secrets.js`), interleaved with identifier-keyed
rules that need the scanner's per-line context, and the module exports only the
class. Exposing the list would mean editing the engine file, which this change
is not allowed to touch and which would risk changing scanner behaviour
(doctrine #2: a rule change is unvalidated until the corpus says otherwise). So
`scripts/lib/chatlog.js` keeps a **local list that mirrors the vendor-shaped
rows** of that table (GitHub PAT / OAuth / fine-grained, `sk-`, `sk_live_`,
Slack, AWS access key id, private-key header, database URLs) and a test pins
each row. Folding both into one exported definition is a follow-up for whoever
next owns `secrets.js` (doctrine #4).

Added because the redactor is the last defence for text that is kept verbatim
(user messages) and the original session's own transcript showed it:

1. `sk-ant-…` keys, and the platform tokens `gcdt_`, `gcft_`, `gtmcp_`.
2. Any run of 32 or more hex characters becomes `[redacted:hex-secret]` — a
   64-hex `CRON_SECRET` was pasted into a user message in the porting session.
   Cost, stated: a full 40-char git sha is also redacted; a 12-char short sha
   is not, and short shas are what a conversation uses.
3. Any `NAME=value` where NAME contains SECRET, TOKEN, KEY, PASSWORD, PASS or
   CREDENTIAL (case-insensitive): NAME is kept, the value is redacted. `==`/`===`
   comparisons are not assignments.

Prose that merely mentions the word ("rotate the secret") is untouched. Prose
secrets with no recognisable shape ("the password is hunter2") remain a
review-time responsibility; the generated header says so and the first real
chat log was read end to end and grepped before commit.

## Failure modes

| Failure | Behaviour |
|---|---|
| No transcript found, or none given | exit 1, named error; never an empty "success" file |
| Transcript holds no conversation | exit 1, named error |
| `--account` absent and not derivable | exit 1, named error |
| Torn final line | skipped |
| Parser drift / unknown dialect | thinner log, never a crash; the committed file is reviewed in its own diff |
| Oversized | per-message caps bound the file |
| HANDOFF note without a chat log | `tests/chatlog.test.js` fails |
| Dangling `CHATLOG_*` link | same test fails |
| Secret in a verbatim user message | shape/hex/assignment redaction; prose secrets are a review responsibility |

## Out of scope

Session-start hook printing the chat-log head (needs a size budget); a shared
exported secret-shape list (see Redaction); a CI check that a chat log exists
for the *current* session (the pairing invariant covers handoff notes only).
