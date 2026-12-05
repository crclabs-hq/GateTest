import type { Metadata } from "next";
import Link from "next/link";
import { siteUrl } from "@/app/lib/site-url";
import { badgeImageUrl, badgeMarkdown, badgeHtml, badgeRst } from "@/app/lib/badge-embed";
import CopyButton from "@/app/components/CopyButton";
import PageHero from "../components/site/PageHero";
import Section from "../components/site/Section";

export const metadata: Metadata = {
  alternates: { canonical: siteUrl("/badge") },
  title: "README Badge — GateTest",
  description:
    "Add a GateTest health score badge to your GitHub README. It shows the grade (A–F) of your latest account scan, and not scanned until one is on record.",
};

const BADGE_GRADES = [
  { grade: "A", score: 94, color: "#059669" },
  { grade: "B", score: 78, color: "#0d9488" },
  { grade: "C", score: 63, color: "#d97706" },
  { grade: "D", score: 45, color: "#ea580c" },
  { grade: "F", score: 22, color: "#dc2626" },
];

function BadgePreview({ grade, score, color }: { grade: string; score: number; color: string }) {
  const label = "GateTest";
  const value = `${grade} (${score})`;
  const labelW = Math.ceil(label.length * 6.8 + 12);
  const valueW = Math.ceil(value.length * 7.5 + 14);
  const total = labelW + valueW;

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${total}" height="20" role="img">
  <title>${label}: ${value}</title>
  <clipPath id="r"><rect width="${total}" height="20" rx="3" fill="#fff"/></clipPath>
  <g clip-path="url(#r)">
    <rect width="${labelW}" height="20" fill="#555"/>
    <rect x="${labelW}" width="${valueW}" height="20" fill="${color}"/>
  </g>
  <g fill="#fff" text-anchor="middle" font-family="Verdana,sans-serif" font-size="11">
    <text x="${labelW / 2}" y="14">${label}</text>
    <text x="${labelW + valueW / 2}" y="14">${value}</text>
  </g>
</svg>`;

  return (
    // eslint-disable-next-line @next/next/no-img-element
    <img
      src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`}
      alt={`GateTest ${grade}`}
      height={20}
    />
  );
}

// Snippets are what the README renders, so they stay dark panels.
const SNIPPET = "flex-1 block rounded-xl bg-panel text-panel-foreground border border-panel-border p-3 font-mono text-xs break-all";

function StepNumber({ n }: { n: number }) {
  return (
    <span className="w-7 h-7 rounded-full bg-accent/10 text-accent text-xs font-bold flex items-center justify-center">{n}</span>
  );
}

export default function BadgePage() {
  // These snippets get pasted into READMEs we can never edit — the domain
  // comes from site-url, never a literal (the Bible: THE DOMAIN).
  const placeholder = "owner/repo";
  // One definition of the snippets (lib/badge-embed.js), shared with the playground result.
  const markdownEmbed = badgeMarkdown(placeholder);
  const htmlEmbed     = badgeHtml(placeholder);
  const rstEmbed      = badgeRst(placeholder);
  const [markdownHead, markdownTail] = markdownEmbed.split(placeholder);
  const [htmlHead, htmlTail]         = htmlEmbed.split(placeholder);
  const [rstHead, rstTail]           = rstEmbed.split(placeholder);

  return (
    <main>
      <PageHero
        eyebrow="README badge"
        title={<>Add a <span className="text-accent">health score badge</span> to your README</>}
        lede="One line of Markdown. The badge shows the grade of your latest account scan, served from the last report."
        actions={
          <Link href="/playground" className="btn-cta px-6 py-3 text-sm font-semibold rounded-xl">
            Scan your repo for free →
          </Link>
        }
      >
        {/* Live badge preview */}
        <div className="card p-6">
          <p className="text-xs font-mono uppercase tracking-widest text-muted mb-4">Sample grades (examples, not live data)</p>
          <div className="flex flex-wrap items-center gap-4">
            {BADGE_GRADES.map((g) => (
              <BadgePreview key={g.grade} {...g} />
            ))}
          </div>
        </div>
      </PageHero>

      <Section narrow title="Quick start">
        <div className="space-y-4">
          {/* Step 1 */}
          <div className="card p-6 space-y-3">
            <div className="flex items-center gap-3">
              <StepNumber n={1} />
              <h3 className="text-sm font-bold text-foreground">Run your first scan</h3>
            </div>
            <p className="text-xs text-muted ml-10">
              Paste your GitHub repo URL in the playground for a free preview. The badge shows your latest account scan; a free preview scan does not update it.
              Paste your GitHub repo URL in the playground for a free preview. The free scan never produces a grade. The badge reads your latest account scan, and reads &ldquo;needs account scan&rdquo; until one is on record.
            </p>
            <div className="ml-10">
              <Link href="/playground" className="btn-cta inline-flex items-center gap-2 px-4 py-2 text-sm font-semibold rounded-xl">
                Open Playground →
              </Link>
            </div>
          </div>

          {/* Step 2 */}
          <div className="card p-6 space-y-3">
            <div className="flex items-center gap-3">
              <StepNumber n={2} />
              <h3 className="text-sm font-bold text-foreground">Copy the badge snippet</h3>
            </div>
            <p className="text-xs text-muted ml-10">
              Replace <code className="text-foreground font-mono">owner/repo</code> with your GitHub repo path.
            </p>

            <div className="ml-10 space-y-3">
              {/* Markdown */}
              <div className="space-y-1">
                <p className="text-xs text-muted font-mono uppercase tracking-widest">Markdown (README.md)</p>
                <div className="flex items-start gap-2">
                  <code className={SNIPPET}>
                    {markdownHead}<span className="text-emerald-400">{placeholder}</span>{markdownTail}
                  </code>
                  <CopyButton text={markdownEmbed} />
                </div>
              </div>

              {/* HTML */}
              <div className="space-y-1">
                <p className="text-xs text-muted font-mono uppercase tracking-widest">HTML</p>
                <div className="flex items-start gap-2">
                  <code className={SNIPPET}>
                    {htmlHead}<span className="text-emerald-400">{placeholder}</span>{htmlTail}
                  </code>
                  <CopyButton text={htmlEmbed} />
                </div>
              </div>

              {/* RST */}
              <div className="space-y-1">
                <p className="text-xs text-muted font-mono uppercase tracking-widest">reStructuredText</p>
                <div className="flex items-start gap-2">
                  <code className={`${SNIPPET} whitespace-pre-wrap`}>
                    {rstHead}<span className="text-emerald-400">{placeholder}</span>{rstTail}
                  </code>
                  <CopyButton text={rstEmbed} />
                </div>
              </div>
            </div>
          </div>

          {/* Step 3 */}
          <div className="card p-6 space-y-3">
            <div className="flex items-center gap-3">
              <StepNumber n={3} />
              <h3 className="text-sm font-bold text-foreground">Commit and push</h3>
            </div>
            <p className="text-xs text-muted ml-10">
              The badge shows your latest account scan and refreshes after the next one. No re-configuration needed.
            </p>
          </div>
        </div>
      </Section>

      <Section alt narrow title="Badge API">
        <div className="overflow-x-auto">
          <table className="v2-table">
            <thead>
              <tr>
                <th>Part of the URL</th>
                <th>Description</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td className="v2-mono text-xs text-[var(--v2-accent)]">owner/repo</td>
                <td className="text-xs text-[var(--v2-muted)]">The GitHub owner and repository, in the path (required). Shows <code className="font-mono">needs account scan</code> until an account scan is on record.</td>
              </tr>
              <tr>
                <td className="v2-mono text-xs text-[var(--v2-accent)]">flake</td>
                <td className="text-xs text-[var(--v2-muted)]">The last segment. <code className="font-mono">flake 2.5%</code> is the share of your tests measured as flaky (they flip between pass and fail) once a run of your test suite has been recorded for the repo. <code className="font-mono">flake not measured</code> means no such run is on record — never a 0%.</td>
              </tr>
            </tbody>
          </table>
        </div>
        <p className="text-xs text-muted font-mono mt-4">
          Endpoint: <span className="text-foreground">GET {badgeImageUrl("owner/repo")}</span>
        </p>
        <p className="text-xs text-muted font-mono mt-1">
          Cache: <span className="text-foreground">5 minutes (max-age=300, public)</span>
        </p>
      </Section>

      <Section>
        <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
          {[
            {
              title: "The grade shows before the code is read",
              body: "Contributors and users see your code quality grade before they read a single line of code.",
            },
            {
              title: "Always up to date",
              body: "The badge reflects the latest completed scan. Run a scan → badge updates. No manual steps.",
            },
            {
              title: "Accountability built in",
              body: "A declining grade is visible to every contributor and every issue reporter.",
            },
          ].map((card) => (
            <div key={card.title} className="card p-5 space-y-2">
              <h3 className="text-sm font-bold text-foreground">{card.title}</h3>
              <p className="text-xs text-muted leading-relaxed">{card.body}</p>
            </div>
          ))}
        </div>

        {/* CTA */}
        <div className="text-center space-y-4 pt-16">
          <p className="text-muted text-sm">Ready to earn your badge?</p>
          <Link href="/playground" className="btn-cta inline-flex items-center gap-2 px-8 py-4 text-sm font-semibold rounded-xl">
            Scan your repo for free →
          </Link>
        </div>
      </Section>
    </main>
  );
}
