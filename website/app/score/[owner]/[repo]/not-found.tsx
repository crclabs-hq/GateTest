/**
 * /score/:owner/:repo with a name no git host allows (page.tsx calls notFound()). The response is a real 404
 * and Next adds noindex. The text is fixed on purpose: the address that was asked for is never printed back.
 */
import Link from "next/link";
import PageHero from "../../../components/site/PageHero";

export default function ScoreNotFound() {
  return (
    <main>
      <PageHero eyebrow="Public repository score" align="center" title="Not a repository address" lede="GateTest quality score" />
      <div className="max-w-5xl mx-auto px-6 py-16" data-state="invalid">
        <div className="card text-center py-16 px-6">
          <h2 className="font-display text-2xl font-bold text-foreground mb-2">That is not a repository address</h2>
          <p className="text-foreground-secondary mb-8">
            A repository name can use letters, digits, dots, hyphens and underscores only. Use owner/name, for example expressjs/express.
          </p>
          <Link href="/score" className="btn-cta inline-flex min-h-11 items-center px-8 py-3">Look up another repository</Link>
        </div>
      </div>
    </main>
  );
}
