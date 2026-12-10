import { describe, expect, test } from "bun:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";

import ModuleGrid from "./ModuleGrid";
import { MODULE_CATEGORIES, totalModuleCount } from "./modules-data";
import { publicModuleName } from "../../lib/module-label";
import { QUICK_TIER_MODULES } from "../../lib/public-facts";
import { price } from "../../lib/product-catalog.ts";

// Mirrors the escaping React applies to text and attribute values.
function escapeHtml(value: unknown): string {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#x27;");
}

const html = renderToStaticMarkup(createElement(ModuleGrid));

function categoryMarker(id: string): string {
  return `id="modules-${escapeHtml(id)}"`;
}

// The markup belonging to one category: from its anchor up to the next one.
function sectionFor(index: number): string {
  const start = html.indexOf(categoryMarker(MODULE_CATEGORIES[index].id));
  const next = MODULE_CATEGORIES[index + 1];
  const end = next ? html.indexOf(categoryMarker(next.id)) : html.length;
  return html.slice(start, end);
}

describe("ModuleGrid intro copy", () => {
  test("states the total module count", () => {
    expect(html).toContain(`${totalModuleCount()} modules total.`);
  });

  test("takes the Quick Scan price and module count from the shared sources", () => {
    expect(String(price("quick"))).toMatch(/\d/);
    expect(html).toContain(
      `The ${escapeHtml(price("quick"))} Quick Scan runs ${QUICK_TIER_MODULES} of them.`,
    );
  });
});

describe("ModuleGrid categories", () => {
  test("renders each category anchor once, in data order", () => {
    let previous = -1;
    for (const category of MODULE_CATEGORIES) {
      const marker = categoryMarker(category.id);
      expect(html.split(marker).length - 1).toBe(1);
      expect(html.indexOf(marker)).toBeGreaterThan(previous);
      previous = html.indexOf(marker);
    }
  });

  test("shows each category's title, blurb and correctly pluralised count", () => {
    MODULE_CATEGORIES.forEach((category, index) => {
      const section = sectionFor(index);
      const count = category.modules.length;

      expect(section).toContain(escapeHtml(category.title));
      expect(section).toContain(escapeHtml(category.blurb));
      expect(section).toContain(`>${count} ${count === 1 ? "module" : "modules"}</span>`);
    });
  });

  test("badges only the coming-soon categories as not available", () => {
    MODULE_CATEGORIES.forEach((category, index) => {
      expect(sectionFor(index).includes(">Not available</span>")).toBe(
        Boolean(category.comingSoon),
      );
    });
  });
});

describe("ModuleGrid module cards", () => {
  test("renders one details card per module within its category", () => {
    MODULE_CATEGORIES.forEach((category, index) => {
      const cards = sectionFor(index).match(/<details\b/g) ?? [];
      expect(cards.length).toBe(category.modules.length);
    });
  });

  test("shows the public name, description and example finding for each module", () => {
    MODULE_CATEGORIES.forEach((category, index) => {
      const section = sectionFor(index);
      for (const mod of category.modules) {
        expect(section).toContain(`>${escapeHtml(publicModuleName(mod.name))}</div>`);
        expect(section).toContain(`>${escapeHtml(mod.description)}</p>`);
        expect(section).toContain(`>${escapeHtml(mod.example)}</code>`);
      }
    });
  });

  test("labels every example finding as illustrative", () => {
    const moduleCount = MODULE_CATEGORIES.reduce((sum, c) => sum + c.modules.length, 0);
    expect(html.split("Illustrative example finding").length - 1).toBe(moduleCount);
  });

  test("renders every card collapsed by default", () => {
    expect(html).not.toMatch(/<details[^>]*\sopen=""/);
  });
});
