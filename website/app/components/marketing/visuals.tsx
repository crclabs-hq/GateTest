import type { ReactNode } from "react";
import { proof, MEASURED_ON, REPRODUCE_LINES } from "../home/home-data";

/**
 * The product visuals the marketing template can put in a hero. Every
 * number is read from data/home-proof.json (scripts/generate-home-proof.js):
 * a real quick-suite scan of OWASP NodeGoat (Apache-2.0), reproducible with
 * the three commands printed under it. Nothing here is typed or invented.
 */

/** The real NodeGoat report: the three-state tally, the first finding, the repeat command. */
export function ReportVisual() {
  const f = proof.findings[0];
  const s = proof.scan;
  return (
    <figure className="mk-visual" style={{ margin: 0 }}>
      <div className="mk-glass mk-rep">
        <div className="mk-rep-h">
          <span className="mk-mono">{proof.target.repo.replace("https://github.com/", "")} @ {proof.target.commit}</span>
          <span className="mk-mono">{proof.target.flags}</span>
        </div>
        <div className="mk-rep-tally">
          <div>
            <span className="mk-rep-n">{s.passed}</span>
            <span className="mk-rep-l"><i className="mk-orb" aria-hidden="true" />passed</span>
          </div>
          <div>
            <span className="mk-rep-n" data-found="">{s.found}</span>
            <span className="mk-rep-l"><i className="mk-found-sq" aria-hidden="true" />found</span>
          </div>
          <div>
            <span className="mk-rep-n">{s.notChecked}</span>
            <span className="mk-rep-l"><i className="mk-ring" aria-hidden="true" />not checked</span>
          </div>
        </div>
        <div className="mk-rep-f">
          <b><i className="mk-found-sq" aria-hidden="true" /><span className="mk-mono">{f.ruleId}</span></b>
          <p><code>{f.file}:{f.line}</code> {f.title}</p>
        </div>
        <div className="mk-rep-cmd" role="region" tabIndex={0} aria-label="Commands that repeat this scan">
          {REPRODUCE_LINES.map((l, i) => (
            <span key={l}>{i ? "\n" : ""}<i>$</i> {l}</span>
          ))}
        </div>
      </div>
      <figcaption className="mk-cap">
        A real scan of OWASP NodeGoat, measured {MEASURED_ON}: {s.files} files, {s.checks} checks, {s.durationMs} ms. Repeat it with the commands above.
      </figcaption>
    </figure>
  );
}

export interface TermLine {
  text: string;
  /** "p" prompt line (sky), "d" dim output, omitted for plain output. */
  kind?: "p" | "d";
}

/** A command window: only for commands that exist (taken from the CLI or MCP docs in the repo). */
export function CommandVisual({ title, lines, caption }: { title: string; lines: TermLine[]; caption?: ReactNode }) {
  return (
    <figure className="mk-visual" style={{ margin: 0 }}>
      <div className="mk-glass mk-term">
        <div className="mk-term-h"><span>{title}</span></div>
        <pre tabIndex={0} aria-label={`${title}, commands`}>
          {lines.map((l, i) => (
            <span key={i} className={l.kind}>{i ? "\n" : ""}{l.kind === "p" ? "$ " : ""}{l.text}</span>
          ))}
        </pre>
      </div>
      {caption && <figcaption className="mk-cap">{caption}</figcaption>}
    </figure>
  );
}

/** A short ruled list in a glass plate: what this page covers, each row a real name from the product. */
export function ListVisual({ title, rows, caption }: { title: string; rows: { label: string; note: string }[]; caption?: ReactNode }) {
  return (
    <figure className="mk-visual" style={{ margin: 0 }}>
      <div className="mk-glass mk-term">
        <div className="mk-term-h"><span>{title}</span></div>
        <ul className="mk-list">
          {rows.map((r) => (
            <li key={r.label}><span className="mk-mono">{r.label}</span><span>{r.note}</span></li>
          ))}
        </ul>
      </div>
      {caption && <figcaption className="mk-cap">{caption}</figcaption>}
    </figure>
  );
}
