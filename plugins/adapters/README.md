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

## Install (one command)

From a project that has the engine installed (`npm install --save-dev @gatetest/cli`),
or from a GateTest checkout:

```
npx gatetest-agent-hooks cursor      # writes .cursor/hooks.json
npx gatetest-agent-hooks codex       # writes .codex/hooks.json
npx gatetest-agent-hooks gemini      # writes .gemini/settings.json
npx gatetest-agent-hooks windsurf    # writes .windsurf/hooks.json
```

(`node plugins/adapters/install.js <agent>` in a checkout.) Add `--user` to write your own
config (`~/.cursor`, `~/.codex`, `~/.gemini`, `~/.codeium/windsurf`) instead of the
project's, `--dir <path>` to target another project, `--dry-run` to see what it would do
and `--uninstall` to remove GateTest's entries.

The installer **merges**. Hooks you already have, and every other setting in the file, are
left exactly as they are; only GateTest's own entries are added or replaced, so running it
twice changes nothing and a moved checkout does not stack a second set. A config file it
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

Gaps, per agent:

- **Cursor.** A "not checked" message cannot be shown to the agent without also granting
  the command, and a GateTest hook never grants, so those messages go to the hook's
  standard error (Cursor's hook log). A brand-new package is an `ask`; Cursor has
  reported `ask` as unreliable in some modes, so treat the hard deny (a package that does
  not exist) as the dependable one.
- **Codex CLI.** No confirm prompt for a hook: a package the check wants a human to
  confirm (new or barely used) is **refused** with the reason, and the user runs the install
  themselves. Hooks need the `codex_hooks` feature switched on and the hook trusted once
  (the installer prints how; it does not edit `config.toml`).
- **Gemini CLI.** No confirm prompt either: same refusal. Project hooks are fingerprinted
  and must be trusted; a changed command is asked about again.
- **Windsurf.** No done gate at all, so the work is judged at the two moments it can be:
  each edit before it is written, and each commit, push or install before it runs.
  `pre_write_code` judges the edit it is handed, so it does **not** read for secrets (the
  secrets module reads files on disk); a secret is caught when it is committed or pushed.
  A refused install or command is exit code 2, as Windsurf has no confirm prompt.

## Protocol status: what was checked, and against what

| Agent | Status | Source |
|---|---|---|
| **Gemini CLI** | **verified** | The hooks reference in the gemini-cli repository, `docs/hooks/reference.md`, and the extension reference, `docs/extensions/reference.md` (events, JSON in and out, exit codes, `decision` and `reason`, `systemMessage`, `${extensionPath}`). |
| **Cursor** | **unverified protocol** | The official hooks page could not be reached when this was written. Shapes are from memory of it, cross-checked against two third-party write-ups that disagree on details. |
| **Codex CLI** | **unverified protocol** | The official hooks page could not be reached. The only confirmed facts are from search excerpts of it: hooks live in `hooks.json` or `config.toml` at user and repo level, are grouped event, matcher, handler, and need to be trusted. The rest follows the documented sameness with Claude Code's schema. |
| **Windsurf** | **unverified protocol** | The official hooks page could not be reached. A search excerpt confirmed that a pre-hook blocks by exiting with code 2, that `pre_write_code` exists, and that payloads carry a `tool_info` object. Field names inside it are from memory. |

"Unverified" means the adapter's tests pin what it emits, which proves the translation and
the control pairs, and cannot prove the agent reads that shape. Before relying on one,
check these against the agent's current hooks page:

- **Cursor:** `hooks.json` location and `"version": 1`; the `beforeShellExecution` answer
  (`permission`, and whether the message keys are `user_message` / `agent_message` or
  `userMessage` / `agentMessage`: the adapter sends both); that `stop` honours
  `followup_message` and sets `loop_count` (a third-party note describes `stop` as notify-only in
  the beta); that the `stop` payload names the project only through `workspace_roots`.
- **Codex CLI:** that `hooks.json` takes Claude Code's `hooks` / `matcher` / `hooks[]`
  shape, with `timeout` in seconds; that the shell tool is named `Bash` with
  `tool_input.command`; that `Stop` honours `{"decision":"block"}`; the `codex_hooks` switch.
- **Windsurf:** `hooks.json` locations and the `command` / `show_output` fields; the
  `tool_info` field names (`file_path`, `edits[].old_string` / `new_string`,
  `command_line`, `cwd`); that stderr reaches the agent on exit code 2.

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
