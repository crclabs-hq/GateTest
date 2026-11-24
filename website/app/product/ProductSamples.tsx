import Link from "next/link";
import { proof, MEASURED_ON, ticked, QUICK_CHECKS } from "../components/home/home-data";
import { CLI_QUICK_COMMAND } from "../lib/distribution";
import { MODULE_CATEGORIES } from "../components/howitworks/modules-data";
import type { Sample } from "./product-data";

/**
 * The "real sample of the deliverable" band. Three shapes:
 *  - findings: the real scan of OWASP NodeGoat (data/home-proof.json,
 *    scripts/generate-home-proof.js), with the command that repeats it.
 *  - catalogue: the module categories and their counts from the catalogue.
 *  - outline: the structure of a deliverable, with no invented figures.
 * Amber marks a finding and nothing else (data-finding).
 */

function FindingsSample({ sample }: { sample: Extract<Sample, { kind: "findings" }> }) {
  const s = proof.scan;
  const shown = proof.findings.slice(0, 3);
  return (
    <>
      <h2 id="pt-sample-h" className="hm-h2">{sample.heading}</h2>
      <p className="hm-lede">{sample.lede}</p>
      <div className="pt-sample hm-plate">
        <dl className="pt-tally">
          <div data-finding><dt>Blocking</dt><dd className="hm-hot">{s.blocking}</dd></div>
          <div><dt>Passed</dt><dd>{s.passed}</dd></div>
          <div><dt>Found</dt><dd>{s.found}</dd></div>
          <div><dt>Not checked</dt><dd>{s.notChecked}</dd></div>
        </dl>
        <ul className="pt-finds" aria-label={`Three of the ${s.blocking} blocking findings`}>
          {shown.map((f) => (
            <li key={`${f.ruleId}:${f.file}:${f.line}`} data-finding>
              <i className="hm-found-mark" aria-hidden="true" />
              <span>
                <b>{ticked(f.title)}</b>
                <code>{f.file}:{f.line}</code>
                {f.fix && <em>Fix: {f.fix}</em>}
              </span>
            </li>
          ))}
        </ul>
      </div>
      <p className="hm-note">
        OWASP NodeGoat at commit {proof.target.commit}, the engine&apos;s quick suite ({QUICK_CHECKS} checks), measured {MEASURED_ON}.
        The hosted Quick Scan runs a subset of those checks and prints the same layout. Repeat it yourself:{" "}
        <code className="pt-cmd">{CLI_QUICK_COMMAND} --offline</code>
      </p>
    </>
  );
}

function CatalogueSample({ sample }: { sample: Extract<Sample, { kind: "catalogue" }> }) {
  const cats = MODULE_CATEGORIES.filter((c) => !c.comingSoon);
  return (
    <>
      <h2 id="pt-sample-h" className="hm-h2">{sample.heading}</h2>
      <p className="hm-lede">{sample.lede}</p>
      <ul className="pt-cats hm-plate">
        {cats.map((c) => (
          <li key={c.id}>
            <span>
              <b>{c.title}</b>
              <small>{c.blurb}</small>
            </span>
            <code>{c.modules.length}</code>
          </li>
        ))}
      </ul>
      <p className="hm-note">
        Counts are modules in the catalogue, read from the same data as the module pages.{" "}
        <Link href="/modules">Browse every module</Link>
      </p>
    </>
  );
}

function OutlineSample({ sample }: { sample: Extract<Sample, { kind: "outline" }> }) {
  return (
    <>
      <h2 id="pt-sample-h" className="hm-h2">{sample.heading}</h2>
      <p className="hm-lede">{sample.lede}</p>
      <ol className="pt-outline hm-plate">
        {sample.items.map((it) => (
          <li key={it.h}>
            <i className="hm-orb" aria-hidden="true" />
            <span>
              <b>{it.h}</b>
              <small>{it.p}</small>
            </span>
          </li>
        ))}
      </ol>
      <p className="hm-note">{sample.note}{sample.noteLink ? <> <Link href={sample.noteLink.href}>{sample.noteLink.label}</Link></> : null}</p>
    </>
  );
}

export function ProductSample({ sample }: { sample: Sample }) {
  if (sample.kind === "findings") return <FindingsSample sample={sample} />;
  if (sample.kind === "catalogue") return <CatalogueSample sample={sample} />;
  return <OutlineSample sample={sample} />;
}
