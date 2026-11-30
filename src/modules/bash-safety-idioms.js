'use strict';
/**
 * Shell idioms bash-safety judges a `|| true` guard by: the teardown / optional-tool / diagnostic-dump /
 * cleanup-function shapes, and the idempotent-cleanup rule (umount, restorecon, chcon, mkdir -p).
 */

/**
 * Teardown by NAME: `wp plugin deactivate x`, `wp plugin uninstall x`, `wp post delete 1`.
 * Removing what may already be gone fails exactly as often as the thing is absent, so the
 * `|| true` hides nothing the script goes on to use (wp-graphql bin/setup-wp-env.sh,
 * install-acf.sh, 2026-11-25). Read on the command words, quoted text blanked. `install`,
 * `activate`, `migrate` and `deploy` are NOT here: they bring state into being.
 */
const TEARDOWN_VERB_RE = /(?:^|[\s;&|(])(?:wp(?:\s+\S+)*?\s+(?:deactivate|uninstall|delete)|(?:[\w.-]+\s+)?(?:deactivate|uninstall))(?=\s|$)/;
/** `command -v tool >/dev/null && tool args || true`: use the tool when it is installed. */
const OPTIONAL_TOOL_RE = /^\s*(?:-\s+)?(?:run:\s*)?(?:command\s+-v|which|type(?:\s+-[Pp])?)\s+(["']?)([\w./-]+)\1\s*(?:&>\s*\/dev\/null|>\s*\/dev\/null(?:\s+2>&1)?|2>\s*\/dev\/null)?\s*&&\s*["']?\$?\{?\2\b[^&;|]*(?:&>[^&;|]*)?(?:\|\|\s*true\s*)?$/;
/** A read-only dump of a log or file: the thing a failure path prints before it exits. */
const DIAGNOSTIC_DUMP_RE = /^\s*(?:-\s+)?(?:run:\s*)?(?:(?:cat|tail|head|journalctl|dmesg)\b|(?:"[^"]*"|\S+)\s+(?:container\s+|compose\s+)?logs\b)/;
/** Functions whose whole job is teardown: their body is cleanup scope. */
const CLEANUP_FUNCTION_RE = /^(?:cleanup|clean_up|teardown|tear_down|shutdown|on_exit|atexit|_?cleanup_\w+|\w+_cleanup|\w+_teardown|stop_\w+|kill_\w+)$/i;
/**
 * Commands whose only failure, once the thing is gone or already in place, is the case the
 * `|| true` exists for (`kill`/`pkill` stay a warning: tests/bash-safety-teardown.test.js pins it): unmounting what may not be
 * mounted, relabelling a path SELinux may not manage, creating a directory that may exist.
 * Judged on the command head alone, never on a path or a file name.
 */
const IDEMPOTENT_CLEANUP_HEADS = new Set(['umount', 'restorecon', 'chcon']);
/** One simple command: no substitution, backtick, chaining, pipe or second statement before the guard. */
const STANDS_ALONE_RE = /^[^$`;&|()<>]*\|\|\s*true\s*$/;
const MKDIR_PARENTS_RE = /(?:^|[\s;&|(])mkdir\s+(?:-[A-Za-z]*p[A-Za-z]*|--parents)(?=\s)/;

/** `|| true` after one simple idempotent-cleanup command (head judged alone), when no state is being created. */
function isIdempotentCleanup(cont, ownHead, stateCreating) {
  const idempotent = IDEMPOTENT_CLEANUP_HEADS.has(ownHead) || (ownHead === 'mkdir' && MKDIR_PARENTS_RE.test(cont));
  return idempotent && STANDS_ALONE_RE.test(cont) && !stateCreating;
}

module.exports = { TEARDOWN_VERB_RE, OPTIONAL_TOOL_RE, DIAGNOSTIC_DUMP_RE, CLEANUP_FUNCTION_RE, isIdempotentCleanup };
