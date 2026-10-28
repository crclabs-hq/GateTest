# GateTest for other AI coding agents

The check the [Claude Code plugin](../claude-code/README.md) runs before an agent
says "done", for the agents that can block: **Cursor**, **Codex CLI**, **Gemini CLI**
and **Windsurf**. Same rules, same answers: the agent cannot finish (or commit, push or
install) with a stub, a TODO, a skipped or removed test, a secret, or a package that does
not exist.

Each adapter is a thin translation layer. It reads the agent's hook payload, asks the
plugin's own scripts (`stop.js`, `guard-git.js`, `guard-install.js`), and answers in the
agent's own block / deny dialect. It contains no rule and no copy of one; fix a rule once
in the engine and every agent gets it.

**Protocol status.** All four adapters were written against each agent's own hook
documentation, fetched 2026-10-28 (the sources are in "Protocol status" below, and the
installer prints the one for the agent you install). The documentation leaves three small
points open; those are listed there as **not verified**. Hook protocols change: a payload an
adapter cannot read, or that names no command to judge, is reported as "not checked" in the
agent's own channel (and lets the work continue); it is never passed in silence.

## Install (one command)

From a project that has the engine installed (`npm install --save-dev @gatetest/cli`),
or from a GateTest checkout:

```
npx gatetest-agent-hooks cursor      # writes .cursor/hooks.json
npx gatetest-agent-hooks codex       # writes .codex/hooks.json
npx gatetest-agent-hooks gemini      # writes .gemini/settings.json
npx gatetest-agent-hooks windsurf    # writes .devin/hooks.json (Windsurf is now Devin Desktop)
```

(`node plugins/adapters/install.js <agent>` in a checkout.) Add `--user` to write your own
config (`~/.cursor`, `~/.codex`, `~/.gemini`, `~/.codeium/windsurf`) instead of the
project's, `--dir <path>` to target another project, `--dry-run` to see what it would do
and `--uninstall` to remove GateTest's entries.

The installer **merges**. Hooks you already have, and every other setting in the file, are
left exactly as they are; only GateTest's own entries are added or replaced, so running it
twice changes nothing and a moved checkout does not stack a second set. Windsurf reads
`.devin/hooks.json` and uses the legacy `.windsurf/hooks.json` only when the first is absent
or defines no hooks, so a project whose hooks live in the legacy file is merged **into that
file**: writing `.devin/hooks.json` there would switch its existing hooks off. A config file it
cannot parse is left untouched and reported. It refuses to run from a temporary `npx`
cache, because the hooks would then point at a folder that is cleaned up; install the
package first.

The hooks find the engine the way the Claude Code plugin does, so an adapter that ships
inside `@gatetest/cli` always has one. Where it cannot be found, or a check cannot run, the
hook says **not checked** and lets the agent continue; it never reports a pass it did not
earn and never blocks on a problem of its own.

## What each agent can enforce

| | Done gate (before "finished") | `git commit` / `git push` | Package installs | Before a file write |
|---|---|---|---|---|
| **Cursor** | `stop` hook: sends the reason back as a follow-up message | `beforeShellExecution` | same hook | not covered |
| **Codex CLI** | `Stop` hook: blocks the stop | `PreToolUse` on `Bash` | same hook | not covered |
| **Gemini CLI** | `AfterAgent`: rejects the response, the reason becomes a new prompt | `BeforeTool` on `run_shell_command` | same hook | not covered |
| **Windsurf** | **none: the agent has no end-of-turn hook** | `pre_run_command` | same hook | `pre_write_code`: stubs, TODOs, skipped and removed tests in the edit about to be written |

Shared behaviour, the same as the Claude Code plugin: an empty diff is never blocked; a
second pass in a row is never blocked (Cursor's `loop_count`, Codex's and Gemini's
`stop_hook_active`); the install check is on by default and `GATETEST_INSTALL_CHECK=0`
turns it off.

**One gate, not two.** Cursor also loads Claude Code hooks from `.claude/settings.json`
(its "third-party hooks" setting, on by default), so a project that has both the Claude Code
plugin or `gatetest --init-claude-md` hooks and the Cursor adapter runs every check twice.
Use one of them per project.

Gaps, per agent:

- **Cursor.** `ask` is supported for `beforeShellExecution`, so a brand-new package asks the
  person. A permission hook that prints anything but valid JSON blocks the command in Cursor,
  so every answer here is JSON, `{"permission":"allow"}` included; a "not checked" message
  travels as the `user_message` and `agent_message` of that allow. `stop` can keep the agent
  working (`followup_message`), but Cursor caps follow-ups with `loop_limit` (default 5), and
  GateTest itself never asks twice in a row.
- **Codex CLI.** Codex does not support `permissionDecision: "ask"`: it marks the hook failed
  **and continues the tool call**. The adapter therefore never emits it. A package the install
  check wants a human to confirm (new or barely used) is **refused** with the reason, and the
  user runs the install themselves. Hooks are on by default but a non-managed hook runs only once
  you have reviewed and trusted it (`/hooks`), and project hooks load only when the project's
  `.codex/` layer is trusted. `Stop` answers JSON only, never plain text.
- **Gemini CLI.** No confirm prompt: the same refusal. Project hooks are fingerprinted and must
  be trusted; a changed command is asked about again.
- **Windsurf (Devin Desktop).** No done gate at all: the end-of-turn events
  (`post_cascade_response`, `post_cascade_response_with_transcript`) are asynchronous and
  notify-only, so the work is judged at the two moments it can be: each edit before it is
  written, and each command (commit, push, install) before it runs. `pre_write_code` judges the
  edit it is handed, so it does **not** read for secrets (the secrets module reads files on
  disk); a secret is caught when it is committed or pushed. Windsurf has no stdout protocol and
  no confirm prompt: a refusal, an `ask` included, is exit code 2 with the reason on stderr.
  Hooks do not run while a workspace is in Restricted Mode.

## Protocol status: what was checked, and against what

Every adapter below was written against the vendor's own documentation, fetched 2026-10-28.

| Agent | Status | Source |
|---|---|---|
| **Cursor** | **verified** (fetched 2026-10-28) | Cursor's hooks page, `https://cursor.com/docs/hooks.md`, and its third-party hooks page, `https://cursor.com/docs/reference/third-party-hooks.md`: `hooks.json` with the required `"version": 1`, per-hook `timeout` (seconds), `beforeShellExecution` in and out, `stop` and `followup_message`, exit code 2, invalid JSON blocks. |
| **Codex CLI** | **verified** (fetched 2026-10-28) | Codex's hooks page, `https://learn.chatgpt.com/docs/hooks.md` (the developers site redirects there): file locations, trust, config shape, `PreToolUse` and `Stop` in and out, `ask` unsupported, timeout in seconds. |
| **Gemini CLI** | **verified** (fetched 2026-10-28) | The gemini-cli repository's `docs/hooks/index.md`, `docs/hooks/reference.md`, `docs/hooks/writing-hooks.md` and `docs/extensions/reference.md`, `https://github.com/google-gemini/gemini-cli/tree/main/docs/hooks`: events, JSON in and out, exit codes, `decision` and `reason`, `systemMessage`, timeout in milliseconds, `${extensionPath}`. |
| **Windsurf (Devin Desktop)** | **verified** (fetched 2026-10-28) | The Cascade hooks page, `https://docs.devin.ai/desktop/cascade/hooks.md`: `.devin/hooks.json` and the legacy fallback, the hook fields, `pre_write_code` and `pre_run_command` payloads, exit code 2, the notify-only end-of-turn events. |

The pages leave a few things open. Those points are **not verified**, and each is written so a
wrong guess costs nothing:

- **Cursor:** whether the person sees `user_message` when it comes with an `allow` (the page
  shows the field for permission answers generally). If not, a "not checked" is still sent to the agent.
- **Windsurf:** the payload of `pre_write_code` for a file that does not exist yet (the page
  shows only a modification; the adapter treats a missing or empty `old_string` as a new file),
  and the Windows PowerShell form of the command (only `command` is written).
- **Gemini CLI:** the page names `hooks/hooks.json` for an extension but does not show the
  file's shape; the extension below uses the same `hooks` object `settings.json` does. The
  installer route, which writes `settings.json`, does not depend on it.

## The Gemini CLI extension

`gemini/` is also a Gemini CLI extension (`gemini-extension.json` plus `hooks/hooks.json`,
the file Gemini reads for extension hooks, written from the same table the installer
uses). Load it from a checkout or an installed package with
`gemini extensions link <path>/plugins/adapters/gemini`. A copied install
(`gemini extensions install`) copies only that folder and would lose the shared code next
to it, so use `link`, or the installer above.

## Files

```
install.js          the one-command installer (also the `gatetest-agent-hooks` command)
lib/guards.js       the three questions, answered by plugins/claude-code and the engine
lib/runner.js       stdin, guard, stdout / stderr / exit code
lib/merge.js        merge into an existing hooks table without touching the user's
<agent>/protocol.js that agent's payloads and block dialect (the only agent-specific logic)
<agent>/config.js   what the installer writes, and where
<agent>/hook.js     the command the agent runs
```
