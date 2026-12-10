"use client";

import { useState } from "react";
import prices from "../../data/competitor-prices.json";
import precision from "../../data/precision.json";
import { compare, corpusNoise } from "./calc.js";

const usd = (n: number) => `$${Math.abs(n).toLocaleString("en-US")}`;

/** Team size in, annual list cost and measured noise out. All arithmetic is in calc.js. */
export function Calculator() {
  const [raw, setRaw] = useState("25");
  const [tierId, setTierId] = useState(prices.gatetest.defaultTier);
  const team = Number(raw);
  const result = compare(prices, team, tierId);
  const noise = corpusNoise(precision);
  const valid = Number.isInteger(team) && team >= 1 && result.ok;

  return (
    <div className="mk-glass mk-tbl-wrap" style={{ padding: 24 }}>
      <form onSubmit={(e) => e.preventDefault()} style={{ display: "flex", gap: 24, flexWrap: "wrap", marginBottom: 20 }}>
        <label>
          <span style={{ display: "block", marginBottom: 6 }}>People who commit code</span>
          <input type="number" inputMode="numeric" min={1} step={1} value={raw} onChange={(e) => setRaw(e.target.value)} aria-describedby="calc-err" style={{ minHeight: 44, minWidth: 120, padding: "0 12px" }} />
        </label>
        <label>
          <span style={{ display: "block", marginBottom: 6 }}>GateTest organisation tier</span>
          <select value={tierId} onChange={(e) => setTierId(e.target.value)} style={{ minHeight: 44, padding: "0 12px" }}>
            {prices.gatetest.tiers.map((t) => (
              <option key={t.id} value={t.id}>{t.name}, {usd(t.monthlyUsd)} a month</option>
            ))}
          </select>
        </label>
      </form>
      <p id="calc-err" role="status" aria-live="polite">{valid ? "" : "Enter a whole number of people, 1 or more."}</p>
      {valid && result.ok && (
        <>
          <p className="mk-prose" aria-live="polite">
            GateTest {result.tier.name}: <b>{usd(result.gatetestAnnualUsd ?? 0)} a year</b>, one flat price for the organisation ({prices.gatetest.status}).
          </p>
          <table className="mk-tbl">
            <caption style={{ textAlign: "left", paddingBottom: 8 }}>Annual list price for {team} {team === 1 ? "person" : "people"}, in US dollars</caption>
            <thead>
              <tr><th scope="col">Tool category</th><th scope="col">Annual list cost</th><th scope="col">Difference with GateTest</th><th scope="col">Source, as of</th></tr>
            </thead>
            <tbody>
              {result.rows.map((r: { id: string; category: string; ok: boolean; annualUsd?: number; savingUsd: number | null; reason?: string }) => {
                const entry = prices.incumbents.find((i) => i.id === r.id);
                return (
                  <tr key={r.id}>
                    <th scope="row" style={{ fontWeight: 500 }}>{r.category}</th>
                    <td>{r.ok && r.annualUsd !== undefined ? usd(r.annualUsd) : `Not priced: ${r.reason}`}</td>
                    <td>{r.savingUsd === null ? "Not checked" : r.savingUsd >= 0 ? `GateTest is ${usd(r.savingUsd)} lower` : `GateTest is ${usd(r.savingUsd)} higher`}</td>
                    <td>{entry && <><a href={entry.source.url} target="_blank" rel="noopener noreferrer">{entry.source.label}</a>, {entry.asOf}</>}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </>
      )}
      <h3 className="mk-sec-h" style={{ fontSize: "1.1rem", marginTop: 24 }}>Noise</h3>
      <p className="mk-prose">
        On {noise.repos} third-party repositories we do not control, {noise.clean} of {noise.repos} finish at zero blocking findings, and {noise.blocking} blocking {noise.blocking === 1 ? "finding is" : "findings are"} reported across all of them. Incumbent tools do not publish a comparable figure that we could source, so their noise is shown as not checked, not estimated.
      </p>
    </div>
  );
}
