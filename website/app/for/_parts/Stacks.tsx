import Link from "next/link";
import { getModuleBySlug, getSlugForModuleName } from "@/app/components/howitworks/module-slugs";

/**
 * Local stacks: each card is the module's own entry in modules-data.ts (the
 * one definition) resolved through module-slugs.ts, so the description and the
 * example finding cannot drift from the real module. A module name that does
 * not resolve renders nothing (a test pins every profile's names).
 */
export function Stacks({ modules, note }: { modules: string[]; note: string }) {
  const cards = modules
    .map((m) => {
      const slug = getSlugForModuleName(m);
      return slug ? getModuleBySlug(slug) : null;
    })
    .filter((m): m is NonNullable<typeof m> => m !== null);
  return (
    <section className="fc-sec" aria-labelledby="fc-stacks">
      <div className="hm-in">
        <h2 id="fc-stacks" className="fc-h2 font-display">Stacks to start with</h2>
        <p className="fc-intro">{note}</p>
        <ul className="fc-stack-list">
          {cards.map((m) => (
            <li key={m.slug} className="hm-plate">
              <Link href={`/modules/${m.slug}`}>
                <h3>{m.name}</h3>
                <p>{m.description}</p>
                <code className="fc-eg" data-finding><span className="fc-eg-l">Example finding: </span>{m.example}</code>
              </Link>
            </li>
          ))}
        </ul>
        <p className="fc-fine">Web teams: see also <Link href="/for/nextjs">Next.js</Link>, <Link href="/for/typescript">TypeScript</Link> and <Link href="/for/nodejs">Node.js</Link>.</p>
      </div>
    </section>
  );
}
