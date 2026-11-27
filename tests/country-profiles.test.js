"use strict";

/**
 * The per-country personalisation (website/app/for/profiles/<slug>.ts, one
 * data file per country). Source-reading tests, as marketing-country-pages
 * does: they never render React.
 *
 * Control pair: the real thing that must fire (a stack name that is not a
 * module, an en-GB word on the US page) and the idiom beside it that must stay
 * quiet (the same word on a page whose spelling it belongs to).
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const FOR = path.resolve(__dirname, "../website/app/for");
const MODULES_DATA = fs.readFileSync(path.resolve(__dirname, "../website/app/components/howitworks/modules-data.ts"), "utf8");

const SLUGS = ["usa", "uk", "eu", "australia", "new-zealand", "singapore", "canada"];
const US_SPELLING = new Set(["usa", "canada"]);

function profileSrc(slug) {
  return fs.readFileSync(path.join(FOR, "profiles", `${slug}.ts`), "utf8");
}

/** The pure spelling check, so the control pair can drive it directly. */
function spellingProblems(src, usSpelling) {
  const bad = usSpelling ? /organisation|colour|\bnoticed? /i : /organization/i;
  const m = src.match(bad);
  return m ? [m[0]] : [];
}

describe("country profiles", () => {
  it("one profile per country, listed in the index", () => {
    const idx = fs.readFileSync(path.join(FOR, "profiles/index.ts"), "utf8");
    for (const slug of SLUGS) {
      assert.ok(fs.existsSync(path.join(FOR, "profiles", `${slug}.ts`)), `${slug}.ts exists`);
      assert.match(profileSrc(slug), new RegExp(`slug: "${slug}"`), `${slug} names its own slug`);
    }
    for (const f of fs.readdirSync(path.join(FOR, "profiles"))) {
      if (["index.ts", "types.ts"].includes(f)) continue;
      assert.ok(SLUGS.includes(f.replace(/\.ts$/, "")), `${f} is a known country`);
    }
    assert.match(idx, /PROFILES/);
  });

  it("every stack module is a real module name in modules-data.ts", () => {
    for (const slug of SLUGS) {
      const list = profileSrc(slug).match(/stackModules:\s*\[([^\]]*)\]/);
      assert.ok(list, `${slug} has stackModules`);
      const names = [...list[1].matchAll(/"([A-Za-z]+)"/g)].map((m) => m[1]);
      assert.ok(names.length >= 3, `${slug} lists at least three stacks`);
      for (const n of names) assert.ok(MODULES_DATA.includes(`name: "${n}"`), `${slug}: ${n} is a module`);
    }
  });

  it("control: a stack name that is not a module would be caught", () => {
    assert.ok(!MODULES_DATA.includes('name: "cobol"'), "a made-up stack is not in the module list");
    assert.ok(MODULES_DATA.includes('name: "python"'), "a real stack is");
  });

  it("each page uses its own country's spelling", () => {
    for (const slug of SLUGS) {
      assert.deepEqual(spellingProblems(profileSrc(slug), US_SPELLING.has(slug)), [], slug);
    }
  });

  it("control: the spelling check fires on the wrong spelling and stays quiet on the right one", () => {
    assert.deepEqual(spellingProblems("an organisation", true), ["organisation"]);
    assert.deepEqual(spellingProblems("an organization", true), []);
    assert.deepEqual(spellingProblems("an organization", false), ["organization"]);
    assert.deepEqual(spellingProblems("an organisation", false), []);
  });

  it("makes no promise the product cannot keep", () => {
    for (const slug of SLUGS) {
      const src = profileSrc(slug);
      assert.ok(!/Aotearoa/i.test(src), `${slug}: no Aotearoa`);
      assert.ok(!/\$\d|\bUSD\b|\bNZD\b|\bAUD\b|\bSGD\b|\bCAD\b|\bEUR\b|\bGBP\b/.test(src), `${slug}: no price or currency`);
      assert.ok(!/24\/7|business hours|within \d+ hours?|trusted by|\bcustomers? (?:like|such as)\b/i.test(src), `${slug}: no support-hours or customer claim`);
      assert.ok(!/\d[\d,]*\s+(?:teams|developers|customers|users)\b/i.test(src), `${slug}: no invented count`);
    }
  });

  it("regulation links point at /regulation pages that exist", () => {
    const catalog = fs.readFileSync(path.resolve(__dirname, "../website/app/regulation/catalog.ts"), "utf8");
    for (const slug of SLUGS) {
      for (const m of profileSrc(slug).matchAll(/slug: "([a-z0-9-]+)", label:/g)) {
        assert.ok(catalog.includes(`slug: "${m[1]}"`), `${slug}: /regulation/${m[1]} exists`);
      }
    }
  });
});
