# GateTest for Claude Code

The check an AI coding agent runs before it says "done". Install it and the
agent cannot finish a turn while its own diff still has a stub, a TODO, a
skipped test, a secret or a blocking finding.

## Install

```
/plugin marketplace add crclabs-hq/gatetest
/plugin install gatetest@gatetest
```

From a local checkout: `/plugin marketplace add ./` then the same install line.
Or load the directory for one session: `claude --plugin-dir plugins/claude-code`.

No other install step. If the project has no GateTest engine the plugin installs
`@gatetest/cli` into its own data directory in the background at session start
(scripts off); until that finishes the hooks say "not checked". Node 20+ and git
are required.

## What it does

| Hook | When | Result |
|---|---|---|
| **Stop** | the agent is about to stop | Looks at the working tree against `HEAD` (staged, unstaged and untracked files), or at the commits since the merge-base when the tree is clean. Blocks with a short reason when it finds stubs, added TODOs, skipped or removed tests, secrets, symptom patches or other blocking findings. |
| **PreToolUse: `git commit`, `git push`** | before the Bash call | Runs the quick suite over what is about to be committed or pushed and denies the call on a blocking finding (secrets included). |
| **PreToolUse: package installs** | before the Bash call | **On by default**, see below. |
| **SessionStart** | session start | Makes sure the engine is present. Silent when it is. |

A blocked stop reads like this, and the agent keeps working:

```
GateTest: not done — 2 stubs added (src/a.js:12, src/b.js:40), 1 test skipped (tests/x.test.js:8). Fix these, then finish.
```

It never blocks on a clean or empty diff, never blocks twice in a row
(`stop_hook_active`), and never turns a problem of its own into a block. If the
engine is missing, git cannot produce a diff, or the quick suite takes longer than
about 40 seconds, it says **not checked** in a message and lets the agent stop.

Commands are read token by token: `echo "git commit"` is not a commit;
`git -C sub commit`, `bash -c "git push"` and `a && git commit` are.

Line continuations (`\` at the end of a line) are removed before the command is
read, as a shell does. `timeout`, `nice`, `ionice`, `stdbuf`, `env`, `sudo`,
`time`, `nohup` and `xargs` in front of a command are read through.

The rules are the engine's own (the fake-fix detector and the quick suite). The
plugin ships no rule of its own.

## The MCP server

`.mcp.json` registers `npx -y @gatetest/mcp-server` so the agent can also call
GateTest's scan, explain, fix and verify tools.

## Package-install check: on by default

Before `npm install`, `pnpm add`, `yarn add`, `pip install` or `cargo add` runs,
the check asks the public registry whether each named package exists and is not
brand-new or barely used (the signs of a hallucinated or "slopsquatted"
dependency). It sends the package names to npm, PyPI and crates.io. **To turn it
off**, set `GATETEST_INSTALL_CHECK=0`, or set the plugin's `install_check` option
to false; off, it makes no network call and prints nothing. `GATETEST_INSTALL_CHECK=1`
still works, and is the default.

A name that does not exist is denied; a package first published in the
last 30 days, or with almost no downloads, asks you to confirm; an unreachable
registry is reported as "not checked" and the install proceeds. Requirements
files (`pip install -r`, also written `-rreq.txt` or `--requirement=x`), constraints
files (`-c`), editable installs (`pip install -e`, also `-e.`), git URLs, paths and
custom registries are not looked up, and the check says so.

## Limits

The commit, push and install guards read the command text; they are not a shell.
They do not follow variable values, aliases, shell functions or programs that run
another program they do not know about. Known, left as they are:

- `g=git; $g commit`: the command word is a variable. The guard says **not
  checked** (it never passes silently, and never denies).
- `busybox git commit` and any other launcher that is not on the wrapper list above.
- Aliases and shell functions that run git under another name.

The **Stop** check is the backstop for all of these: whatever route the commit
took, the diff is judged again when the agent says it is done.

## Without the plugin

`gatetest --init-claude-md` writes the same hooks into a project's
`.claude/settings.json` (merging with what is there). Use one or the other: with
both, each hook runs twice.

## Settings and environment

| Name | Effect |
|---|---|
| `GATETEST_ENGINE_ROOT` | Use this `@gatetest/cli` directory instead of searching. |
| `GATETEST_INSTALL_CHECK=0` | Turn the package-install check off (it is on by default). |
| `GATETEST_NPM_REGISTRY`, `GATETEST_NPM_DOWNLOADS`, `GATETEST_PYPI`, `GATETEST_PYPISTATS`, `GATETEST_CRATES` | Registry base URLs, for a mirror. |
