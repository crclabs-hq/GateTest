import type { Metadata } from "next";
import Link from "next/link";
import { contentMetadata, breadcrumbSchema, jsonLd } from "../lib/seo/schema";
import changelog from "../data/changelog.json";
import released from "../data/released.json";
import decisions from "../data/changelog-approved.json";
import { Hero, Section } from "../components/v2";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { distribution, SOURCE_REPO_URL } from "@/app/lib/distribution";

// eslint-disable-next-line @typescript-eslint/no-require-imports
const { buildReleaseNotes } = require("../lib/release-notes") as {
  buildReleaseNotes: (data: unknown, released?: unknown, decisions?: unknown) => ReleaseNotes;
};

// The release notes are DERIVED, never typed. website/app/data/changelog.json
// is the raw merge log that scripts/generate-changelog.js writes from the main
// branch; app/lib/release-notes.js turns it into customer-facing notes, keeping
// only product changes whose titles pass the public filter (no sibling-repo
// names, paths, environment variables or Known Issue numbers) and counting the
// rest as omitted. tests/changelog-sync.test.js pins the raw file to the
// repository; tests/release-notes.test.js lints the notes published below.

export const metadata: Metadata = contentMetadata({
  title: "Changelog — what changed in each GateTest release",
  description:
    "Release notes for GateTest, grouped by version into New, Improved and Fixed. Derived from the merge history of the main branch; changes that cannot be described without internal detail are omitted, and the full history lives in the repository.",
  path: "/changelog",
  keywords: ["gatetest changelog", "gatetest release notes", "code quality gate updates"],
});

type Section = { id: string; label: string; items: string[] };
type Release = {
  version: string | null;
  status: "released" | "prepared" | "unknown" | "unreleased";
  date: string | null;
  sections: Section[];
  hardening: number;
  partial: boolean;
};
type ReleaseNotes = {
  releases: Release[];
  notItemised: number;
  total: number;
  releasedVersion: string | null;
  releasedCheckedAt: string | null;
  releasedAgeDays: number | null;
  releasedStale: boolean;
};

const notes = buildReleaseNotes(changelog, released, decisions);
const generated = new Date(changelog.generatedAt);
const OPEN_ITEMS = 8; // items shown per section before "show more"
const OPEN_RELEASES = 1; // releases expanded by default

const longDate = (iso: string | null) =>
  iso
    ? new Date(`${iso}T00:00:00Z`).toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric", timeZone: "UTC" })
    : "date unknown";

function SectionList({ s }: { s: Section }) {
  const shown = s.items.slice(0, OPEN_ITEMS);
  const rest = s.items.slice(OPEN_ITEMS);
  return (
    <div className="mt-5">
      <h4 className="text-xs font-mono uppercase tracking-widest text-accent">{s.label}</h4>
      <ul className="mt-2 list-disc pl-5 space-y-1.5 text-base text-foreground leading-snug marker:text-muted">
        {shown.map((t) => <li key={t}>{t}</li>)}
      </ul>
      {rest.length > 0 && (
        <details className="mt-2">
          <summary className="cursor-pointer text-sm text-foreground-secondary hover:text-accent min-h-6 py-1">
            Show {rest.length} more {s.label.toLowerCase()}
          </summary>
          <ul className="mt-2 list-disc pl-5 space-y-1.5 text-base text-foreground leading-snug marker:text-muted">
            {rest.map((t) => <li key={t}>{t}</li>)}
          </ul>
        </details>
      )}
    </div>
  );
}

function ReleaseBody({ r }: { r: Release }) {
  return (
    <>
      {r.sections.map((s) => <SectionList key={s.id} s={s} />)}
      {r.hardening > 0 && (
        <p className="mt-5 text-base text-foreground-secondary">Security hardening ({r.hardening} {r.hardening === 1 ? "change" : "changes"})</p>
      )}
      {r.partial && (
        <p className="mt-4 text-xs text-muted">History for this release is shown from the oldest change this page reads, so it may be incomplete.</p>
      )}
    </>
  );
}

function releaseTitle(r: Release): string {
  return r.version ? `Version ${r.version}` : "Unreleased";
}

// What the data proves about each version: released, prepared (newer than the
// published package), or not checked. A version is never assumed released.
const STATUS_NOTE: Record<Release["status"], string> = {
  released: "",
  prepared: "Prepared, not yet released",
  unknown: "Release status not checked",
  unreleased: "Merged since the last version bump",
};

function ReleaseHeading({ r, id }: { r: Release; id?: string }) {
  const note = STATUS_NOTE[r.status];
  return (
    <h2 id={id} className="font-display text-2xl font-semibold text-foreground flex flex-wrap items-baseline gap-x-3 gap-y-1">
      {/* Each item is unbreakable; the ROW wraps between them, so nothing overflows at 320. */}
      <span className="whitespace-nowrap">{releaseTitle(r)}</span>
      <span className="text-sm font-normal text-muted tabular-nums whitespace-nowrap">{longDate(r.date)}</span>
      {note && <span className="text-sm font-normal text-warning whitespace-nowrap">{note}</span>}
    </h2>
  );
}

export default function ChangelogPage() {
  const open = notes.releases.slice(0, OPEN_RELEASES);
  const collapsed = notes.releases.slice(OPEN_RELEASES);
  const empty = notes.releases.length === 0;

  return (
    <main>
      <NonceScript
        type="application/ld+json"
        dangerouslySetInnerHTML={{
          __html: jsonLd(breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: "Changelog" }])),
        }}
      />

      <Section wrap={false}>
        <div className="v2-wrap">
          <Hero
            kicker="Release notes"
            title="What changed in each release"
            lede={
              <>
                Customer-facing changes, grouped by version into New, Improved and Fixed. Each note comes from a
                change merged to the main branch and was read before it was listed. A version marked
                &ldquo;Prepared&rdquo; is merged and not yet published to npm. Changes to our own security
                handling are counted, not described.
              </>
            }
            actions={<Link href="/precision" className="v2-btn">Precision benchmark &rarr;</Link>}
          />
        </div>
      </Section>

      <Section>
        <p className="text-sm text-foreground-secondary">
          Current engine version <span className="font-mono text-foreground">v{changelog.currentVersion}</span>
          {" · "}
          {notes.releasedVersion
            ? <>published on npm: <span className="font-mono text-foreground">v{notes.releasedVersion}</span>{notes.releasedCheckedAt ? ` (checked ${notes.releasedCheckedAt.slice(0, 10)})` : ""}{notes.releasedStale && notes.releasedAgeDays !== null ? `; published version last checked ${notes.releasedAgeDays} days ago` : ""}</>
            : "published version not checked"}
          {" · "}
          {notes.notItemised} of {notes.total} changes are not itemised here; the full history is in the repository
          {" · "}
          read {generated.toISOString().slice(0, 10)}
          {distribution.actionPublic && (
            <>
              {" · "}
              <a href={SOURCE_REPO_URL} className="inline-flex items-center min-h-6 hover:text-accent" rel="noopener">full commit history</a>
            </>
          )}
        </p>

        {empty && (
          <p className="mt-10 text-base text-foreground-secondary max-w-[62ch]">
            No customer-facing changes could be listed from the merge history this build read. That is a
            limit of what could be read, not a statement that nothing changed.
          </p>
        )}

        <div className="mt-10 space-y-12">
          {open.map((r) => (
            <article key={`${r.version}-${r.date}`} aria-labelledby={`rel-${r.version ?? "latest"}`}>
              <ReleaseHeading r={r} id={`rel-${r.version ?? "latest"}`} />
              <ReleaseBody r={r} />
            </article>
          ))}
          {collapsed.length > 0 && (
            <details>
              <summary className="cursor-pointer text-base font-medium text-foreground hover:text-accent min-h-6 py-1">
                Show {collapsed.length} older {collapsed.length === 1 ? "release" : "releases"}
              </summary>
              <div className="mt-8 space-y-12">
                {collapsed.map((r) => (
                  <article key={`${r.version}-${r.date}`}>
                    <ReleaseHeading r={r} />
                    <ReleaseBody r={r} />
                  </article>
                ))}
              </div>
            </details>
          )}
        </div>

        <p className="mt-12 text-sm text-muted max-w-[62ch] leading-relaxed">
          Want to see the engine on code it does not control? The{" "}
          <Link href="/precision" className="text-foreground-secondary hover:text-accent transition-colors">precision benchmark</Link>{" "}
          is measured against third-party repositories.
        </p>
      </Section>
    </main>
  );
}
