import Link from "next/link";
import { SUPPORT_EMAIL } from "@/app/lib/site-url";

/** Enterprise = Contact (CLAUDE.md PRICING): no price, no checkout, a mailto and the /enterprise page. */
export function EnterpriseBand({ line }: { line: string }) {
  return (
    <section className="fc-ent" aria-labelledby="fc-ent">
      <div className="hm-in">
        <div className="hm-plate fc-ent-plate">
          <div>
            <h2 id="fc-ent" className="fc-h2 font-display">Enterprise, with a signed record</h2>
            <p>{line}</p>
          </div>
          <div className="fc-acts">
            <a className="btn-cta hm-btn" href={`mailto:${SUPPORT_EMAIL}?subject=GateTest%20Enterprise`}>Contact {SUPPORT_EMAIL}</a>
            <Link className="btn-secondary hm-btn" href="/enterprise">About Enterprise</Link>
          </div>
        </div>
      </div>
    </section>
  );
}
