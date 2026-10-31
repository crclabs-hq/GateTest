"use client";

import Link from "next/link";
import { usePathname } from "next/navigation";
import { NAV_COMMANDS } from "./_ui/commands";
import { Kbd } from "./_ui/Kbd";

function isCurrent(pathname: string | null, href: string): boolean {
  if (!pathname) return false;
  if (href === "/admin") return pathname === "/admin" || pathname === "/admin/overview";
  return pathname === href || pathname.startsWith(`${href}/`);
}

export function ConsoleNav() {
  const pathname = usePathname();
  return (
    <nav className="mc-nav" aria-label="Console sections">
      <div className="mc-brand">Mission Control</div>
      {NAV_COMMANDS.map((c) => {
        const name = c.label.replace("Go to ", "");
        // A pillar whose page is not built is shown, disabled, with its stage: never a link to a 404.
        if (c.stage) {
          return (
            <span key={c.id} className="mc-nav-off" aria-disabled="true">
              {name}
              <span>{c.stage}</span>
            </span>
          );
        }
        return (
          <Link key={c.id} href={c.href} aria-current={isCurrent(pathname, c.href) ? "page" : undefined}>
            {name}
            {c.hint ? <Kbd>{c.hint}</Kbd> : null}
          </Link>
        );
      })}
    </nav>
  );
}
