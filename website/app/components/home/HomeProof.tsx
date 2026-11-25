import { proof, ticked } from "./home-data";

/**
 * "It finds the line, and says why": the lines the ssrf finding points at,
 * read from the NodeGoat checkout the proof script scanned, with the
 * engine's own fix text. NodeGoat is Apache-2.0: the excerpt is attributed
 * and linked to its source commit.
 */
const KEYWORDS = /\b(if|const|return)\b/g;

function Code({ text }: { text: string }) {
  const parts = text.split(KEYWORDS);
  return <>{parts.map((p, i) => (i % 2 ? <span key={i} className="hm-k">{p}</span> : p))}</>;
}

export function HomeProof() {
  const ex = proof.ssrfExcerpt;
  const f = proof.findings[0];
  const first = ex.lines[0].n;
  const last = ex.lines[ex.lines.length - 1].n;
  const source = `${proof.target.repo}/blob/${proof.target.commit}/${ex.file}#L${first}-L${last}`;
  return (
    <section id="proof" className="hm-section hm-proof" aria-labelledby="hm-proof-h">
      <div className="hm-in hm-two">
        <div>
          <h2 id="hm-proof-h" className="hm-h2">It finds the line, and says why.</h2>
          <p className="hm-lede">
            NodeGoat is an app OWASP wrote to be insecure. Here GateTest follows a web address from the request
            straight into an outgoing call, and stops the commit.
          </p>
        </div>
        <figure className="hm-plate hm-code">
          <figcaption className="hm-code-h">
            <span>{ex.file}</span>
            <a href={source} rel="noopener noreferrer">OWASP NodeGoat, {proof.target.license}</a>
          </figcaption>
          <pre tabIndex={0} aria-label={`Lines ${first} to ${last} of ${ex.file}`}>
            {ex.lines.map((l) => (
              <span key={l.n} className="hm-l" data-finding={l.n === ex.line ? "" : undefined}>
                <i>{l.n}</i>
                <Code text={l.code} />
              </span>
            ))}
          </pre>
          <div className="hm-find" data-finding>
            <b><i className="hm-found-mark" aria-hidden="true" />{f.ruleId}, line {f.line}</b>
            {ticked(f.fix ?? "")}
          </div>
        </figure>
      </div>
    </section>
  );
}
