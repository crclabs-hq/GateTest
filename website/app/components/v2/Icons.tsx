/**
 * The v2 icon set: small, stroke-based, currentColor, no filled emoji-style
 * glyphs (the 2026-09-22 pass removed emoji icons from developers, badge,
 * mcp, scan/url, fixes and the URL-scan flow — this is what replaces them
 * site-wide). Every icon is 16x16 by default via `size`.
 */
type IconProps = { size?: number; className?: string };

export function IconLock({ size = 16, className = "" }: IconProps) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" className={className} aria-hidden="true">
      <rect x="5" y="10" width="14" height="10" rx="2" />
      <path d="M8 10V7a4 4 0 018 0v3" />
    </svg>
  );
}
