"use strict";

/**
 * A country page's FAQ answers, its FAQPage JSON-LD and its metadata must
 * print a module's label ("Log PII"), never its engine id ("logPii"). The
 * label lives in website/app/lib/module-label.js (one home); the FAQ answer
 * that names the three leading modules once joined raw ids.
 */

const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const { loadTsTree } = require("./helpers/load-ts-tree");
const { BUILT_IN_MODULES } = require("../src/core/registry");
const { moduleLabel } = require("../website/app/lib/module-label");

const { COUNTRIES } = loadTsTree("app/for/countries.ts");
const { countryFaq, countryMetadata } = loadTsTree("app/for/[country]/seo.ts");
const { faqSchema } = loadTsTree("app/lib/seo/schema.ts");

// camelCase ids only: a plain lowercase id ("secrets") is also an English word.
const RAW_IDS = Object.keys(BUILT_IN_MODULES).filter((id) => id !== moduleLabel(id) && /[A-Z]/.test(id));

function rendered(country) {
  const faq = countryFaq(country);
  return [
    ...faq.flatMap((f) => [f.q, f.a]),
    JSON.stringify(faqSchema(faq)),
    JSON.stringify(countryMetadata(country)),
  ].join("\n");
}

function rawIdsIn(text) {
  return RAW_IDS.filter((id) => new RegExp(`\\b${id}\\b`).test(text));
}

describe("country FAQ and JSON-LD print module labels, not ids", () => {
  it("has a non-empty id set to check", () => {
    assert.ok(RAW_IDS.length > 20);
    for (const id of ["logPii", "envVars", "tlsSecurity", "webHeaders"]) assert.ok(RAW_IDS.includes(id), id);
  });

  it("control: the raw-id detector fires on the old joined string", () => {
    const old = COUNTRIES.find((c) => c.topThreeModules.some((m) => RAW_IDS.includes(m)));
    assert.ok(old, "some country leads with a camelCase module");
    assert.ok(rawIdsIn(old.topThreeModules.join(", ")).length > 0);
  });

  for (const c of COUNTRIES) {
    it(`${c.slug}: no raw module id in FAQ, FAQPage JSON-LD or metadata`, () => {
      assert.deepEqual(rawIdsIn(rendered(c)), []);
    });
    it(`${c.slug}: the "matter most" answer names the three labels`, () => {
      const a = countryFaq(c).find((f) => /matter most/.test(f.q)).a;
      assert.ok(a.startsWith(c.topThreeModules.map((m) => moduleLabel(m)).join(", ")));
    });
  }
});
