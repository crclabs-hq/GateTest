import Image from "next/image";
import Link from "next/link";
import { NavIconGlyph } from "./NavIcon";
import type { NavColumn, NavFeatured, NavItem } from "./site-nav";

/**
 * The pieces a mega-menu panel and the phone sheet share: an item row (icon
 * tile, title, one line), a titled column and the feature card. Styles live in
 * mega-nav.css; every colour there is a token.
 */

export function ItemLink({
  item,
  onClick,
  className = "",
  current = false,
  compact = false,
}: {
  item: NavItem;
  onClick?: () => void;
  className?: string;
  current?: boolean;
  compact?: boolean;
}) {
  const inner = (
    <>
      {!compact && <span className="mega-tile"><NavIconGlyph name={item.icon} /></span>}
      <span className="mega-text">
        <span className={`mega-title ${current ? "text-accent-light" : "text-foreground"}`}>
          {item.label}{item.external && !item.href.startsWith("mailto:") ? " ↗" : ""}
        </span>
        {item.status && <span className="mega-chip"><span className="mega-ring" aria-hidden="true" />{item.status}</span>}
        {item.desc && !compact && <span className="mega-desc">{item.desc}</span>}
      </span>
    </>
  );
  // Renders in both the desktop panel and the phone sheet. min-h-11 (44px)
  // covers the sheet, the primary nav's <1280px target.
  const cls = `mega-item flex items-center gap-3 min-h-11 rounded-xl px-2.5 py-2 hover:bg-[var(--surface)] focus-visible:bg-[var(--surface)] transition-colors ${className}`;
  return item.external ? (
    <a href={item.href} className={cls} onClick={onClick} rel="noopener noreferrer">{inner}</a>
  ) : (
    <Link href={item.href} className={cls} onClick={onClick} aria-current={current ? "page" : undefined}>{inner}</Link>
  );
}

export function Column({
  column,
  pathname,
  onNavigate,
}: {
  column: NavColumn;
  pathname: string | null;
  onNavigate?: () => void;
}) {
  return (
    <div className={column.compact ? "mega-col mega-col-compact" : "mega-col"}>
      <p className="mega-col-title">{column.title}</p>
      <ul className="mega-list">
        {column.items.map((item) => (
          <li key={item.href + item.label}>
            <ItemLink
              item={item}
              compact={column.compact}
              onClick={onNavigate}
              current={!item.external && item.href === pathname}
            />
          </li>
        ))}
      </ul>
    </div>
  );
}

export function FeatureCard({ card, onNavigate }: { card: NavFeatured; onNavigate?: () => void }) {
  return (
    <Link href={card.href} className="mega-feature" onClick={onNavigate}>
      <span className="mega-feature-art" aria-hidden="true">
        <Image src={card.image} alt="" width={400} height={300} unoptimized loading="lazy" />
      </span>
      <span className="mega-feature-title">{card.title}</span>
      <span className="mega-feature-text">{card.text}</span>
      <span className="mega-feature-cta">{card.cta} <span aria-hidden="true">→</span></span>
    </Link>
  );
}
