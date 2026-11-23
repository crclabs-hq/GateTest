import type { NavIcon as IconName } from "./site-nav";

/**
 * The header's icon set: 24px stroke glyphs drawn inline (no dependency, no
 * network). Decorative only: the item's title is the accessible name, so the
 * svg is aria-hidden. Colour is currentColor, set by the tile in mega-nav.css.
 */
const PATHS: Record<IconName, string> = {
  search: "M11 4a7 7 0 100 14 7 7 0 000-14zM21 21l-4.5-4.5",
  globe: "M12 3a9 9 0 100 18 9 9 0 000-18zM3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z",
  wordpress: "M12 3a9 9 0 100 18 9 9 0 000-18zM7 8l3.5 9L13 10l2.5 7L18 8",
  layers: "M12 3l9 5-9 5-9-5 9-5zM3 13l9 5 9-5M3 17.5l9 5 9-5",
  terminal: "M4 5h16v14H4zM8 10l3 2.5L8 15M13 15h4",
  branch: "M7 4v10M7 18a2 2 0 100-4 2 2 0 000 4zM17 8a2 2 0 100-4 2 2 0 000 4zM17 8c0 5-10 3-10 8",
  plug: "M9 3v5M15 3v5M6 8h12v3a6 6 0 01-12 0V8zM12 17v4",
  editor: "M8 7l-5 5 5 5M16 7l5 5-5 5M14 4l-4 16",
  gate: "M5 21V9a7 7 0 0114 0v12M9 21v-9a3 3 0 016 0v9M3 21h18",
  grid: "M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z",
  target: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 8a4 4 0 100 8 4 4 0 000-8zM12 11.2a.8.8 0 100 1.6.8.8 0 000-1.6z",
  flow: "M5 6a2 2 0 100 .01M19 6a2 2 0 100 .01M12 18a2 2 0 100 .01M5 8c0 4 7 3 7 8M19 8c0 4-7 3-7 8",
  shield: "M12 3l8 3v6c0 4.5-3.2 7.8-8 9-4.8-1.2-8-4.5-8-9V6l8-3zM9 12l2.2 2.2L15.5 10",
  chain: "M10 14a4 4 0 005.7 0l3-3a4 4 0 00-5.7-5.7l-1 1M14 10a4 4 0 00-5.7 0l-3 3A4 4 0 0011 18.7l1-1",
  access: "M12 5a1.5 1.5 0 100 .01M5 8.5l7 1.5 7-1.5M12 10v4M9 20l3-6 3 6",
  bug: "M9 8a3 3 0 016 0v1H9V8zM8 9h8v6a4 4 0 01-8 0V9zM4 12h4M16 12h4M5 6l3 2M19 6l-3 2M5 19l3-2M19 19l-3-2",
  scale: "M12 4v16M6 20h12M5 7h14M5 7l-3 7a3 3 0 006 0L5 7zM19 7l-3 7a3 3 0 006 0l-3-7z",
  users: "M9 11a3.5 3.5 0 100-7 3.5 3.5 0 000 7zM2.5 20a6.5 6.5 0 0113 0M16 4.5a3.5 3.5 0 010 6.5M18 14a6 6 0 013.5 6",
  lock: "M6 11h12v9H6zM8.5 11V8a3.5 3.5 0 017 0v3M12 15v2",
  stack: "M12 3l9 4.5-9 4.5-9-4.5L12 3zM3 12l9 4.5 9-4.5M3 16.5L12 21l9-4.5",
  host: "M4 5h16v5H4zM4 14h16v5H4zM8 7.5h.01M8 16.5h.01",
  badge: "M4 8h16v8H4zM4 12h8M12 8v8",
  book: "M4 5a2 2 0 012-2h13v16H6a2 2 0 00-2 2V5zM4 19a2 2 0 012-2h13M9 8h6",
  rocket: "M5 15c-1.5 1.5-2 4-2 6 2 0 4.5-.5 6-2M12 15l-3-3c1-4 4-8 11-9 0 7-4.500 10-8 12zM15 9a1 1 0 100 .01",
  gear: "M12 9a3 3 0 100 6 3 3 0 000-6zM12 3v3M12 18v3M3 12h3M18 12h3M5.6 5.6l2.1 2.1M16.3 16.3l2.1 2.1M18.4 5.6l-2.1 2.1M7.7 16.3l-2.1 2.1",
  api: "M8 8l-4 4 4 4M16 8l4 4-4 4M13 6l-2 12",
  pen: "M4 20l1-4L16 5a2.100 2.100 0 013 3L8 19l-4 1zM14 7l3 3",
  log: "M6 3h12v18l-3-2-3 2-3-2-3 2V3zM9 8h6M9 12h6",
  term: "M5 4h11a3 3 0 013 3v13H8a3 3 0 01-3-3V4zM9 8h6M9 12h4",
  pulse: "M3 12h4l2-6 4 12 2-6h6",
  wave: "M3 12c2-6 4-6 6 0s4 6 6 0 4-6 6 0",
  check: "M12 3a9 9 0 100 18 9 9 0 000-18zM8 12.200l2.800 2.800L16 9.500",
  flask: "M9 3h6M10 3v6L4.500 19a1.500 1.500 0 001.300 2h12.400a1.500 1.500 0 001.300-2L14 9V3M7.500 15h9",
  radar: "M12 12l6-6M12 3a9 9 0 109 9M12 7a5 5 0 105 5M12 11.200a.8.8 0 100 1.600.8.8 0 000-1.600z",
  sliders: "M4 7h10M18 7h2M4 17h2M10 17h10M16 4v6M8 14v6",
  crosshair: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 3v5M12 16v5M3 12h5M16 12h5",
  bolt: "M13 3L5 13.500h6L10 21l8-10.500h-6L13 3z",
  file: "M6 3h8l4 4v14H6zM14 3v4h4M9 12h6M9 16h6",
  life: "M12 3a9 9 0 100 18 9 9 0 000-18zM12 8.500a3.500 3.500 0 100 7 3.500 3.500 0 000-7zM5.600 5.600l3.900 3.900M14.500 14.500l3.900 3.900M18.400 5.600l-3.900 3.900M9.500 14.500l-3.900 3.900",
  building: "M5 21V4h9v17M14 9h5v12M3 21h18M8 8h2M8 12h2M8 16h2",
};

export function NavIconGlyph({ name }: { name: IconName | undefined }) {
  if (!name) return null;
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d={PATHS[name]} />
    </svg>
  );
}
