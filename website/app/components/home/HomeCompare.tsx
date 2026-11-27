import Link from "next/link";

/**
 * The compare strip: one link per page under /compare (the index there lists
 * the same seven). The names are the competitors' own product names.
 */
const TOOLS = [
  { slug: "sonarqube", name: "SonarQube" },
  { slug: "snyk", name: "Snyk" },
  { slug: "semgrep", name: "Semgrep" },
  { slug: "codeql", name: "CodeQL" },
  { slug: "deepsource", name: "DeepSource" },
  { slug: "eslint", name: "ESLint" },
  { slug: "github-code-scanning", name: "GitHub code scanning" },
];

export function HomeCompare() {
  return (
    <section id="compare" className="hm-section hm-cmp" aria-labelledby="hm-cmp-h">
      <div className="hm-in">
        <h2 id="hm-cmp-h" className="hm-h2">One gate instead of a stack of tools.</h2>
        <p className="hm-lede">Side by side with the tools you may run today, including where they are the better fit.</p>
        <ul className="hm-cmp-list">
          {TOOLS.map((t) => (
            <li key={t.slug}><Link className="btn-secondary hm-chip-link" href={`/compare/${t.slug}`}>GateTest vs {t.name}</Link></li>
          ))}
        </ul>
        <p className="hm-note"><Link href="/compare">All comparisons</Link></p>
      </div>
    </section>
  );
}
