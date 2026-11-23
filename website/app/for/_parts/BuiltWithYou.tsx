import Link from "next/link";

/**
 * The team-feel section. Only mechanisms that exist: /coming (with its
 * notify list), /changelog, the free public-repo PR comment, and the local
 * MCP server (free where it runs on your machine, CLAUDE.md MCP row). No
 * community size, no member counts, no quotes.
 */
export function BuiltWithYou({ teamLine, zoneNote }: { teamLine: string; zoneNote: string }) {
  const items = [
    { href: "/coming", title: "Follow what is coming", line: "Pen testing, exploit proof and more, each with an honest status. Leave your email for pen testing and we write once, when it opens." },
    { href: "/changelog", title: "Read every release", line: "The public changelog lists what changed and when, so you see the product move." },
    { href: "/github/setup", title: "Free on public repositories", line: "On every pull request, through the App and the Action: one comment, only new findings, silent when clean." },
    { href: "/mcp", title: "The local MCP server is free", line: "Run GateTest inside your own AI tools, on your machine, at no charge." },
  ];
  return (
    <section className="fc-sec" aria-labelledby="fc-with">
      <div className="hm-in">
        <h2 id="fc-with" className="fc-h2 font-display">Built with you</h2>
        <p className="fc-intro">{teamLine}</p>
        <ul className="fc-with hm-plate">
          {items.map((i) => (
            <li key={i.href}>
              <Link href={i.href}>
                <h3>{i.title}</h3>
                <p>{i.line}</p>
              </Link>
            </li>
          ))}
        </ul>
        <p className="fc-zone">{zoneNote} Write to support from any time zone; no response hours are published.</p>
      </div>
    </section>
  );
}
