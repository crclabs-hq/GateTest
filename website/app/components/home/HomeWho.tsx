import Link from "next/link";
import { GLUECRON_DOOR_PATH as MERJAX_DOOR_PATH } from "@/app/lib/gluecron-door";

/**
 * "Built for where you work": four audiences, each card ONE link to a real
 * route (the heading is the link; its ::after covers the card). The WordPress
 * and websites card also carries a second link, so both doors are reachable.
 * The pictures are decorative, so their alt text is empty.
 */
const CARDS = [
  { id: "engineers", img: "eng", title: "Engineers", href: "/developers", text: "One command on your laptop or in any pipeline. Reports in SARIF, JUnit and JSON." },
  { id: "enterprise", img: "ent", title: "Enterprise", href: "/enterprise", text: "Runs inside your own network, with no internet access. Sign reports with a key only you hold." },
  { id: "sites", img: "sites", title: "WordPress and websites", href: "/wp", text: "No code needed. Give us the address of a site you own and get a plain-language health report.", more: { href: "/web", label: "Scan any website" } },
  { id: "merjax", img: "merge", title: "Teams on Merjax", href: MERJAX_DOOR_PATH, text: "The gate is built into the git host, on every push and pull request." },
];

export function HomeWho() {
  return (
    <section className="hm-section hm-who" aria-labelledby="hm-who-h">
      <div className="hm-in">
        <h2 id="hm-who-h" className="hm-h2">Built for where you work.</h2>
        <ul className="hm-cards">
          {CARDS.map((c) => (
            <li key={c.id} id={c.id} className="hm-plate hm-card">
              {/* eslint-disable-next-line @next/next/no-img-element */}
              <img src={`/images/home/${c.img}.webp`} width={800} height={602} alt="" aria-hidden="true" loading="lazy" decoding="async" />
              <div>
                <h3><Link href={c.href}>{c.title}</Link></h3>
                <p>{c.text}</p>
                {c.more && <Link href={c.more.href} className="hm-card-more">{c.more.label}</Link>}
              </div>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
