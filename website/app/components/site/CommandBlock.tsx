import CopyButton from "../CopyButton";

/**
 * A command the visitor pastes into a terminal or a CI file, with a Copy
 * button. It stays a dark panel in both themes because that is what their
 * terminal shows (the --panel tokens are theme-independent by design).
 *
 * The text is rendered and copied from the same string, so what is shown is
 * exactly what lands on the clipboard. Callers pass strings from
 * app/lib/cli-invocation.js rather than typing a command.
 */
export default function CommandBlock({
  command,
  label,
  prompt = true,
}: {
  command: string;
  /** What is being copied, for the button's accessible name ("Copy <label>"). */
  label: string;
  /** Show a "$ " prompt (not copied). Off for file contents. */
  prompt?: boolean;
}) {
  return (
    <div className="mb-2 flex items-start justify-between gap-3 rounded-lg border border-panel-border bg-panel px-4 py-3">
      <code className="min-w-0 overflow-x-auto whitespace-pre font-[var(--font-mono)] text-xs text-panel-foreground sm:text-sm">
        {prompt && <span className="select-none text-panel-muted" aria-hidden="true">$ </span>}
        {command}
      </code>
      <CopyButton text={command} label={label} variant="label" className="shrink-0" />
    </div>
  );
}
