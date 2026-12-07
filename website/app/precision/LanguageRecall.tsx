import languageRecall from "../data/language-recall.json";
import { buildLanguageTable } from "../lib/language-recall";
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { freshness, MAX_AGE_DAYS } = require("../lib/data-freshness") as {
  freshness: (g: string, max: number, o?: { engineVersion?: string }) => { label: string; current: boolean; ageDays: number | null };
  MAX_AGE_DAYS: { languageRecall: number };
};

// Every number here comes from website/app/data/language-recall.json, which
// scripts/language-recall.js writes from a run of the Go, Python, Java and
// Rust rules over reliability-corpus/language-recall/. It is rendered
// through website/app/lib/language-recall.js — the module the script
// validates with — and tests/language-recall.test.js fails when the file and
// a fresh measurement disagree. A document that cannot be read renders as
// "not measured" with the reason, never as a table of zeros.
//
// State is carried by shape and words, not colour: ● caught, ○ missed,
// ◌ not measured.

const table = buildLanguageTable(languageRecall);
const recallFresh = freshness(languageRecall.generatedAt, MAX_AGE_DAYS.languageRecall, { engineVersion: languageRecall.engineVersion });
const label = "v2-kicker text-[var(--v2-accent)] mb-4";
const numCell = "v2-mono text-right";

function Count({ n, of }: { n: number; of: number }) {
  return (
    <span className="v2-mono">
      {n === of ? "●" : "○"} {n} of {of}
    </span>
  );
}

export default function LanguageRecall() {
  return (
    <section className="mt-12" aria-labelledby="language-recall-heading">
      <h2 id="language-recall-heading" className={label}>
        Languages — recall on our own written fixtures, not real-world code
      </h2>
      <p className="text-foreground-secondary max-w-[66ch] leading-relaxed mb-4">
        These figures are recall on fixtures GateTest wrote itself, not on real-world code, so they say nothing about how many real bugs are caught. The Go, Python, Java and Rust checks are line rules. Each one is held to bugs taken from a public
        write-up &mdash; a post-mortem, the language&rsquo;s own documentation, an OWASP cheat sheet &mdash;
        planted in a small file, with the safe idiom that most resembles it in a file beside it.{" "}
        <em>Caught</em> means the rule reported the planted line; a <em>finding elsewhere</em> is any report
        on the quiet file or on an unmarked line, and counts against precision. These fixtures were written
        alongside the rules, so a perfect precision column here is a floor, not a verdict: the repository
        table above is where precision is measured on code nobody here wrote.
      </p>

      {"rows" in table ? (
        <>
          <div className="overflow-x-auto">
            <table className="v2-table min-w-160">
              <caption className="sr-only">
                Planted bugs caught and findings elsewhere, per language
              </caption>
              <thead>
                <tr>
                  <th scope="col">Language</th>
                  <th scope="col">Planted bugs caught</th>
                  <th scope="col" className="text-right">Recall</th>
                  <th scope="col" className="text-right">Findings elsewhere</th>
                  <th scope="col" className="text-right">Precision</th>
                  <th scope="col">Quiet idioms kept quiet</th>
                </tr>
              </thead>
              <tbody>
                {table.rows.map((r) => (
                  <tr key={r.language}>
                    <th scope="row" className="font-medium text-left">{r.displayName}</th>
                    <td><Count n={r.caught} of={r.expected} /></td>
                    <td className={numCell}>{r.recall ?? "not measurable"}</td>
                    <td className={numCell}>{r.falsePositives}</td>
                    <td className={numCell}>{r.precision ?? "nothing fired"}</td>
                    <td><Count n={r.quietCasesClean} of={r.quietCases} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>

          <h3 className="mt-8 mb-3 text-sm font-medium text-[var(--v2-fg)]">
            Missed, and why a line rule cannot see it
          </h3>
          <ul className="space-y-3 max-w-[72ch] text-sm leading-relaxed">
            {table.rows.flatMap((r) =>
              r.misses.map((m) => (
                <li key={m.id}>
                  <span>
                    <span className="v2-mono text-[var(--v2-muted)]">○ missed {m.id}</span>{" "}
                    <span className="text-[var(--v2-fg)]">{m.title}.</span>{" "}
                    {m.why ? <span className="text-foreground-secondary">{m.why} </span> : null}
                    <a href={m.source.url} className="text-accent hover:underline" rel="noopener">
                      {m.source.title}
                    </a>
                  </span>
                </li>
              )),
            )}
          </ul>
          <p className="mt-4 text-sm text-[var(--v2-muted)] max-w-[66ch] leading-relaxed">
            {recallFresh.label}, by{" "}
            <code className="font-mono">{languageRecall.source}</code>
            {recallFresh.current ? "" : ` (${recallFresh.ageDays ?? "unknown"} days ago; this table is re-measured when the script is run, not on a schedule)`}{" "}
            over <code className="font-mono">{languageRecall.corpus}</code>. Every case names its write-up and the
            quiet idiom beside it; the build fails if a language catches fewer planted bugs, or reports more
            findings elsewhere, than the floors in{" "}
            <code className="font-mono">reliability-corpus/language-recall.json</code>.
          </p>
        </>
      ) : (
        <p className="text-sm text-[var(--v2-fg)] max-w-[62ch]">
          ◌ Not measured. {table.reason}
        </p>
      )}
    </section>
  );
}
