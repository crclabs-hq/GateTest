import Link from "next/link";

/**
 * "Coming next": what is being designed, each with an honest status from the
 * build plan and the ADRs. No dates (none is on record) and nothing to buy.
 * The follow action is the /coming page. Ids match the anchors on /coming.
 */
const ITEMS = [
  { id: "pen-testing", title: "Penetration testing", status: "Planned, not scheduled", text: "Authorised, scoped attack testing of a live site, as its own product. Not part of any scan today." },
  { id: "exploit-proof", title: "Exploit proof", status: "In design", text: "A finding comes with proof it can be exploited, run safely in a sandbox, so you fix what is real first." },
  { id: "detonation", title: "Supply-chain detonation", status: "In design", text: "A new dependency is installed in a walled-off sandbox and watched before it reaches your code." },
  { id: "server-shield", title: "Server shield", status: "In design", text: "Runtime protection for the servers your code runs on, plus checks for the common ways they are left open." },
  { id: "threat-intel", title: "Threat-intel flywheel", status: "In design", text: "New advisories and attack write-ups become new checks, only after they pass our precision tests." },
  { id: "assurance-modes", title: "Assurance modes", status: "In design", text: "You choose how much the gate does for you: manual, assisted or autopilot." },
];

export function HomeComing() {
  return (
    <section id="coming" className="hm-section hm-soon" aria-labelledby="hm-soon-h">
      <div className="hm-in">
        <h2 id="hm-soon-h" className="hm-h2">What we are building next.</h2>
        <p className="hm-lede">Six things on the way. None is on sale, and each shows where it honestly stands.</p>
        <ul className="hm-soon-grid">
          {ITEMS.map((i) => (
            <li key={i.id} className="hm-plate hm-soon-card">
              <span className="hm-badge"><i className="hm-ring" aria-hidden="true" />Coming. {i.status}</span>
              <h3><Link href={`/coming#${i.id}`}>{i.title}</Link></h3>
              <p>{i.text}</p>
            </li>
          ))}
        </ul>
        <Link className="btn-secondary hm-btn hm-soon-all" href="/coming">Follow what is coming</Link>
      </div>
    </section>
  );
}
