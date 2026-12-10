"use client";
import { useState } from "react";
import prices from "../../data/competitor-prices.json";
import precision from "../../data/precision.json";
import { Block } from "../marketing/MarketingPage";
import { compare, corpusNoise, rowView, usd } from "../../../../src/core/cost-calculator.js";

/** Team size in, annual list cost and measured noise out. All arithmetic is in src/core/cost-calculator.js. */
export function Calculator() {
  const [raw, setRaw] = useState("25"), [tierId, setTierId] = useState(prices.gatetest.defaultTier);
  const team = Number(raw), result = compare(prices, team, tierId), noise = corpusNoise(precision);
  const valid = Number.isInteger(team) && team >= 1 && result.ok;
  const field = { display: "block", marginBottom: 6 }, ctl = { minHeight: 44, padding: "0 12px" };
  return (
    <Block title="Cost and noise calculator" lede="Change the number of people who commit code. Nothing is sent anywhere; the sum runs in your browser.">
      <div className="mk-glass mk-tbl-wrap" style={{ padding: 24 }}>
        <form onSubmit={(e) => e.preventDefault()} style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: 20 }}>
          <label><span style={field}>People who commit code</span><input type="number" inputMode="numeric" min={1} step={1} value={raw} onChange={(e) => setRaw(e.target.value)} aria-describedby="calc-err" style={{ ...ctl, minWidth: 120 }} /></label>
          <label><span style={field}>GateTest organisation tier</span><select value={tierId} onChange={(e) => setTierId(e.target.value)} style={ctl}>{prices.gatetest.tiers.map((t) => <option key={t.id} value={t.id}>{t.name}, {usd(t.monthlyUsd)} a month</option>)}</select></label>
        </form>
        <p id="calc-err" role="status" aria-live="polite">{valid ? "" : "Enter a whole number of people, 1 or more."}</p>
        {valid && result.ok && (<>
          <p className="mk-prose" aria-live="polite">GateTest {result.tier.name}: <b>{usd(result.gatetestAnnualUsd ?? 0)} a year</b>, one flat price for the organisation ({prices.gatetest.status}).</p>
          <table className="mk-tbl">
            <caption style={{ textAlign: "left", paddingBottom: 8 }}>Annual list price for {team} {team === 1 ? "person" : "people"}, in US dollars</caption>
            <thead><tr>{["Tool category", "Annual list cost", "Difference with GateTest", "Source, as of"].map((h) => <th key={h} scope="col">{h}</th>)}</tr></thead>
            <tbody>{result.rows.map((r) => {
              const entry = prices.incumbents.find((i) => i.id === r.id), v = rowView(r);
              return <tr key={r.id}><th scope="row" style={{ fontWeight: 500 }}>{r.category}</th><td>{v.cost}</td><td>{v.diff}</td><td>{entry && <><a href={entry.source.url} target="_blank" rel="noopener noreferrer">{entry.source.label}</a>, {entry.asOf}</>}</td></tr>;
            })}</tbody>
          </table>
        </>)}
        <h3 className="mk-sec-h" style={{ fontSize: "1.1rem", marginTop: 24 }}>Noise</h3>
        <p className="mk-prose">On {noise.repos} third-party repositories we do not control, {noise.clean} of {noise.repos} finish at zero blocking findings, and {noise.blocking} blocking {noise.blocking === 1 ? "finding is" : "findings are"} reported across all of them. Incumbent tools do not publish a comparable figure that we could source, so their noise is shown as not checked, not estimated.</p>
      </div>
      <p className="mk-prose">Prices are public list prices, not quotes, each with its source and date. A plan we could not price at your team size says so instead of guessing. GateTest prices are the approved plan and are not live yet. The noise figure comes from our nightly precision run on pinned third-party repositories, published at /precision.</p>
    </Block>
  );
}
