import Link from "next/link";
import CopyButton from "../CopyButton";
import { NonceScript } from "@/app/lib/seo/NonceScript";
import { breadcrumbSchema, jsonLd } from "@/app/lib/seo/schema";

/**
 * Shared parts of the hub pages (/integrations, /docs): the breadcrumb with
 * its BreadcrumbList data, the state mark with its word, and a copyable code
 * block. State is told by shape as well as colour (DESIGN.md section 4): a
 * passed or available thing is the filled orb, a thing that is not open yet is
 * the hollow ring, and the word always sits beside it.
 */

export function Crumbs({ current, path }: { current: string; path: string }) {
  const data = breadcrumbSchema([{ name: "GateTest", path: "/" }, { name: current, path }]);
  return (
    <>
      <NonceScript type="application/ld+json" dangerouslySetInnerHTML={{ __html: jsonLd(data) }} /* gluecron:allow-static-scan — ld+json breadcrumb from page-constant props; jsonLd() escapes < (website/app/lib/seo/schema.ts:240); retired-ok: the host pragma keeps its old namespace */ />
      <nav aria-label="Breadcrumb" className="hb-crumbs">
        <Link href="/">GateTest</Link>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{current}</span>
      </nav>
    </>
  );
}

export function StateMark({ available, word }: { available: boolean; word: string }) {
  return (
    <p className="hb-state">
      <span className={available ? "hm-orb" : "hm-ring"} aria-hidden="true" />
      <span>{word}</span>
    </p>
  );
}

export function CodeBlock({ label, code }: { label: string; code: string }) {
  return (
    <div className="hb-code">
      <div className="hb-code-h">
        <span>{label}</span>
        <CopyButton text={code} label={label} variant="label" />
      </div>
      {/* tabIndex: a wide command scrolls sideways, so it must be reachable by keyboard */}
      <pre tabIndex={0} aria-label={label}><code>{code}</code></pre>
    </div>
  );
}
