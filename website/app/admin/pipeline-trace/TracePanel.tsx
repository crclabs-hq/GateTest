/**
 * TracePanel — a glass panel for a result the operator asked for (a trace, a
 * feed). It wears the shared panel classes of _ui/primitives.css, so it is
 * the same plate as every <Panel>; it takes no ReadView because a trace is a
 * click, not a read the page keeps fresh. The header says what it shows and,
 * on the right, where the number came from and when.
 *
 * Rendered inside the client page; useId keeps the heading id unique per panel.
 */

import { useId, type ReactNode } from "react";

export function TracePanel({
  title,
  stamp,
  children,
  className,
}: {
  title: ReactNode;
  /** Source and time, right of the title: "Traced 12s ago", "no trace yet". */
  stamp?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  const headingId = useId();
  return (
    <section className={`gt-panel${className ? ` ${className}` : ""}`} aria-labelledby={headingId}>
      <div className="gt-panel-h">
        <h2 id={headingId}>{title}</h2>
        {stamp ? <span className="gt-read-stamp">{stamp}</span> : null}
      </div>
      <div className="gt-panel-b">{children}</div>
    </section>
  );
}
