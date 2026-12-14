import type { ReactNode } from "react";
import { customerDetail } from "@/app/lib/not-checked-copy";
import { SalesGate } from "@/app/components/SalesGate";

export interface PackRule { id: string; cwe?: string | null; title?: string }
export interface SarifSample { ruleId: string; level: string; path: string; line: number; message: string; basis?: string }
export interface Specimen {
  repo: string;
  url: string;
  sha: string;
  verdict: string;
  filesRead: number;
  blocking: number;
  advisory: number;
  notChecked: number;
  seconds: number;
  sample?: SarifSample[];
}
export interface ChooserPack {
  id: string;
  name: string;
  situation: string;
  description: string;
  category: string;
  ruleCount: number;
  rules: PackRule[];
  inputs: string[];
  reports: string[];
  specimens: Specimen[];
  /** Price and how it is sold, from lib/product-catalog.ts. */
  offer?: { price: string; line: string; cta: string; subject: string; checkoutTier?: string };
}

/** Four answers, told by shape as well as colour (DESIGN.md section 4). */
export const MARK: Record<string, { word: string; shape: string }> = {
  PASSED: { word: "Passed", shape: "rounded-full bg-[var(--blue-mark)]" },
  BLOCKED: { word: "Blocked", shape: "rounded-[2px] bg-[var(--found)]" },
  ADVISORY: { word: "Advisory", shape: "rotate-45 scale-[.85] bg-[var(--warn)]" },
  "NOT CHECKED": { word: "Not checked", shape: "rounded-full border-[1.5px] border-[var(--ink-2)]" },
};

export function Mark({ verdict, size = "size-2.5" }: { verdict: string; size?: string }) {
  const m = MARK[verdict] ?? MARK["NOT CHECKED"];
  return <i aria-hidden="true" className={`mr-2.5 inline-block shrink-0 ${size} ${m.shape}`} />;
}

function detail(s: Specimen): string {
  if (s.verdict === "BLOCKED") return `${s.blocking} blocking`;
  if (s.verdict === "ADVISORY") return `${s.advisory} to review`;
  if (s.verdict === "NOT CHECKED") return `${s.notChecked} not read`;
  return "nothing found";
}

const H3 = "mb-2 mt-6 text-[15px] font-semibold text-[var(--ink)]";
const NOTE = "mt-2.5 text-[13px] leading-normal text-[var(--ink-2)]";
const CODE = "m-0 overflow-x-auto rounded-xl border border-white/15 bg-[var(--ground-deep)]/60 px-4 py-3.5 font-mono text-[13px] leading-[1.55] text-[var(--ink)] shadow-[inset_0_2px_6px_color-mix(in_srgb,black_45%,transparent)]";
const TH = "py-2.5 text-left align-baseline";

function Chips({ items }: { items: string[] }) {
  return (
    <>
      {items.map((x) => (
        <span key={x} className="rounded-full border border-white/20 bg-white/5 px-2.5 py-0.5 text-[13px]">{x}</span>
      ))}
    </>
  );
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid grid-cols-1 gap-1.5 border-t border-white/10 py-3 min-[901px]:grid-cols-[96px_1fr] min-[901px]:gap-3">
      <dt className="pt-0.5 text-sm text-[var(--ink-2)]">{label}</dt>
      <dd className="m-0 flex flex-wrap gap-1.5 text-[15px]">{children}</dd>
    </div>
  );
}

const EXITS: [string, string][] = [
  ["0", "Passed or advisory: nothing proven blocks the release"],
  ["1", "Blocked by a rule whose measured precision is at least 0.95"],
  ["2", "Not checked: an input could not be read, and the report names it"],
];

export default function PackPlate({ pack, idPrefix, measuredAt, contactEmail }: {
  pack: ChooserPack;
  idPrefix: string;
  measuredAt: string;
  contactEmail: string;
}) {
  const row = pack.specimens.find((r) => Array.isArray(r.sample) && r.sample.length > 0);
  const x = row?.sample?.[0];
  const heading = `${idPrefix}-${pack.id}`;
  return (
    <article aria-labelledby={heading} className="glass relative min-w-0 overflow-hidden rounded-3xl px-5 pb-[22px] pt-6 min-[901px]:px-[34px] min-[901px]:pb-[30px] min-[901px]:pt-[34px]">
      <h2 id={heading} className="m-0 bg-[image:var(--g-text)] bg-clip-text pb-[.06em] text-[23px] font-semibold leading-[1.15] tracking-tight text-transparent min-[901px]:text-[27px]">{pack.name}</h2>
      <p className="mb-0 mt-3 text-base text-[var(--ink-2)]">{pack.description}</p>
      <dl className="m-0 mt-5">
        <Fact label="Reads"><Chips items={pack.inputs} /></Fact>
        <Fact label="Hands you"><Chips items={pack.reports} /></Fact>
        <Fact label="Runs">On your machine. {pack.ruleCount} checks. Nothing is sent anywhere.</Fact>
      </dl>

      <h3 className={H3}>Rules</h3>
      <table className="w-full border-collapse text-sm">
        <tbody>
          {pack.rules.map((r) => (
            <tr key={r.id} className="border-t border-white/10">
              <th scope="row" className="w-[46%] break-words py-2 pr-3.5 text-left align-baseline font-normal"><code className="font-mono text-[.92em] text-[var(--ink)]">{r.id}</code></th>
              <td className="py-2 align-baseline text-[var(--ink-2)]">{r.title ?? ""}{r.cwe ? <> <span className="whitespace-nowrap font-mono text-xs text-[var(--sky)]">{r.cwe}</span></> : null}</td>
            </tr>
          ))}
        </tbody>
      </table>

      <h3 className={H3}>Run it</h3>
      <pre className={CODE}><code>{`gatetest-audit ./your-repo --profile=${pack.id} \\
  --format=sarif,html --out-dir=./report \\
  --attest --key=release.pem`}</code></pre>
      <dl className="m-0 mt-3">
        {EXITS.map(([code, text]) => (
          <div key={code} className="grid grid-cols-[28px_1fr] gap-2.5 py-1.5 text-sm text-[var(--ink-2)]">
            <dt><code className="font-mono text-[var(--ink)]">{code}</code></dt>
            <dd className="m-0">{text}</dd>
          </div>
        ))}
      </dl>
      <p className={NOTE}>No network calls during the run. With <code className="font-mono text-[var(--ink)]">--attest</code> the verdict is signed as a DSSE v1 envelope with Ed25519, verifiable offline.</p>

      {row && x ? (
        <>
          <h3 className={H3}>From the report on {row.repo}</h3>
          <pre className={CODE}><code className="whitespace-pre-wrap break-words">{`{
  "ruleId": "${x.ruleId}",
  "level": "${x.level}",
  "location": "${x.path}:${x.line}",
  "message": ${JSON.stringify(customerDetail(x.message))},
  "policyBasis": "${x.basis ?? ""}"
}`}</code></pre>
          <p className={NOTE}>Quoted from the SARIF 2.1.0 output. It is advisory because this rule&apos;s precision has not been measured on enough unseen code to let it block.</p>
        </>
      ) : null}

      <h3 className={H3}>Tried on public code</h3>
      <table className="w-full border-collapse text-[15px]">
        <thead>
          <tr className="text-[13px] font-medium text-[var(--ink-2)]">
            <th scope="col" className="pb-2.5 text-left font-medium">Repository</th>
            <th scope="col" className="pb-2.5 text-left font-medium">Answer</th>
            <th scope="col" className="pb-2.5 text-right font-medium">Files</th>
            <th scope="col" className="pb-2.5 text-right font-medium">Time</th>
          </tr>
        </thead>
        <tbody>
          {pack.specimens.map((s) => {
            const m = MARK[s.verdict] ?? MARK["NOT CHECKED"];
            return (
              <tr key={s.repo} className="border-t border-white/10">
                <th scope="row" className={`${TH} break-words pr-2 font-mono text-sm font-normal`}>
                  <a className="text-[var(--ink)] no-underline hover:underline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[var(--sky)]" href={s.url} rel="noopener noreferrer">{s.repo}</a>
                </th>
                <td className={TH}>
                  <Mark verdict={s.verdict} />
                  <span className={s.verdict === "BLOCKED" ? "text-[var(--found-ink)]" : ""}>{m.word}</span>
                  <span className="ml-5 block text-[13px] text-[var(--ink-2)]">{detail(s)}</span>
                </td>
                <td className={`${TH} text-right font-mono text-sm tabular-nums text-[var(--ink-2)]`}>{s.filesRead}</td>
                <td className={`${TH} whitespace-nowrap pl-2 text-right font-mono text-sm tabular-nums text-[var(--ink-2)]`}>{s.seconds.toFixed(1)} s</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <p className="mb-5 mt-3 text-[13px] text-[var(--ink-2)]">Run on {measuredAt} against each repository at a pinned commit.</p>
      {pack.offer ? (
        <p className="mb-4 mt-0 text-[15px] text-[var(--ink-2)]" data-pack-offer={pack.id}>
          <b className="text-[19px] font-semibold text-[var(--ink)]">{pack.offer.price}</b>{" "}
          {pack.offer.line}
        </p>
      ) : null}
      {pack.offer?.checkoutTier ? (
        <SalesGate
          closed={
            <a
              className="btn-primary inline-flex h-[46px] items-center px-6 text-base no-underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--sky)]"
              href={`mailto:${contactEmail}?subject=${encodeURIComponent(pack.offer.subject)}`}
            >
              Talk to us
            </a>
          }
        >
          <a
            className="btn-primary inline-flex h-[46px] items-center px-6 text-base no-underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--sky)]"
            href={`/checkout?tier=${encodeURIComponent(pack.offer.checkoutTier)}`}
          >
            {pack.offer.cta}
          </a>
        </SalesGate>
      ) : (
        <a
          className="btn-primary inline-flex h-[46px] items-center px-6 text-base no-underline focus-visible:outline-2 focus-visible:outline-offset-4 focus-visible:outline-[var(--sky)]"
          href={`mailto:${contactEmail}?subject=${encodeURIComponent(pack.offer?.subject ?? pack.name)}`}
        >
          {pack.offer?.cta ?? "Ask about this audit"}
        </a>
      )}
    </article>
  );
}
