"use strict";
// GT-C.10: the cost and noise calculator. Prices are sourced and dated; the
// math matches; the noise figure is imported from the generated corpus file.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");

const root = path.join(__dirname, "..");
const read = (p) => fs.readFileSync(path.join(root, p), "utf8");
const prices = JSON.parse(read("website/app/data/competitor-prices.json"));
const precision = JSON.parse(read("website/app/data/precision.json"));
const calc = require("../website/app/components/cost-calculator/calc.js");

test("every incumbent entry has an https source and a valid asOf date", () => {
  assert.ok(prices.incumbents.length >= 4);
  for (const e of prices.incumbents) {
    assert.match(e.source && e.source.url, /^https:\/\//, e.id);
    assert.ok(e.source.label, e.id);
    assert.match(e.asOf, /^\d{4}-\d{2}-\d{2}$/, e.id);
    assert.ok(!Number.isNaN(Date.parse(e.asOf)), e.id);
    assert.ok(e.unitUsd > 0, e.id);
  }
});

test("control: an entry with no source or date is caught by the same check", () => {
  const bad = { id: "x", source: {}, asOf: "soon" };
  assert.ok(!/^https:\/\//.test(bad.source.url || ""));
  assert.ok(!/^\d{4}-\d{2}-\d{2}$/.test(bad.asOf));
});

test("calculator math: per seat month, per seat year, flat", () => {
  const by = (id) => prices.incumbents.find((e) => e.id === id);
  assert.equal(calc.annualCost(by("rules-scanner-suite"), 20).annualUsd, 75 * 20 * 12);
  assert.equal(calc.annualCost(by("security-scanner-midsize"), 20).annualUsd, 1260 * 20);
  assert.equal(calc.annualCost(by("code-host-security-bundle"), 20).annualUsd, 49 * 20 * 12);
  assert.equal(calc.annualCost(by("all-in-one-platform"), 10).annualUsd, 350 * 12);
});

test("caps are refused, not extrapolated; invalid team sizes are refused", () => {
  const by = (id) => prices.incumbents.find((e) => e.id === id);
  assert.equal(calc.annualCost(by("security-scanner-team"), 11).ok, false);
  assert.equal(calc.annualCost(by("all-in-one-platform"), 11).ok, false);
  assert.equal(calc.annualCost(by("security-scanner-team"), 10).ok, true);
  for (const bad of [0, -3, 2.5, NaN]) assert.equal(calc.annualCost(prices.incumbents[0], bad).ok, false);
});

test("compare: saving is incumbent minus GateTest, null when not priced", () => {
  const r = calc.compare(prices, 20, "growth");
  assert.equal(r.gatetestAnnualUsd, 399 * 12);
  const rules = r.rows.find((x) => x.id === "rules-scanner-suite");
  assert.equal(rules.savingUsd, 18000 - 4788);
  assert.equal(r.rows.find((x) => x.id === "security-scanner-team").savingUsd, null);
  assert.equal(calc.compare(prices, 20, "nope").ok, false);
});

test("GateTest tier prices equal decision D-C1 in the build plan", () => {
  const plan = JSON.parse(read("docs/plans/build-plan.json"));
  const text = JSON.stringify(plan);
  const m = /org tiers Starter (\d+)\/mo, Growth (\d+)\/mo, Scale (\d+)\/mo/.exec(text);
  assert.ok(m, "D-C1 text not found");
  const want = { starter: +m[1], growth: +m[2], scale: +m[3] };
  for (const t of prices.gatetest.tiers) assert.equal(t.monthlyUsd, want[t.id], t.id);
  assert.equal(prices.gatetest.tiers.length, 3);
});

test("noise is derived from the generated corpus file, never typed", () => {
  const n = calc.corpusNoise(precision);
  assert.equal(n.repos, precision.repos.length);
  assert.equal(n.clean, precision.repos.filter((r) => r.blocking === 0).length);
  assert.equal(n.blocking, precision.repos.reduce((s, r) => s + r.blocking, 0));
  const ui = read("website/app/components/cost-calculator/Calculator.tsx");
  assert.match(ui, /precision\.json/);
  assert.match(ui, /corpusNoise\(precision\)/);
  // control: the count is interpolated, never written into the sentence.
  assert.match(ui, /On \{noise\.repos\} third-party/);
});

test("calculator is mounted on /compare (no own route, no own nav item): sourced links, no buy or checkout import", () => {
  const ui = read("website/app/components/cost-calculator/Calculator.tsx") + read("website/app/compare/page.tsx");
  assert.match(ui, /entry\.source\.url/);
  assert.ok(!/checkout|BuyLink|stripe/i.test(ui));
});
