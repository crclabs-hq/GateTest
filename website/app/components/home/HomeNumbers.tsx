import siteStats from "../../data/site-stats.json";
import { proof, QUICK_CHECKS, TESTS_PASSING, SCAN_SECONDS, PACKAGE_MB, NODE_MAJOR } from "./home-data";

/**
 * The numbers plate: one glass plate, one figure row (DESIGN.md section 4).
 * Every figure names its source in `src`, which the page prints as a title
 * and tests/home-page-data.test.js pins:
 *   checks, quick       data/site-stats.json (generated from `gatetest --list`)
 *   scan seconds        data/home-proof.json (median of the measured runs)
 *   dependencies        root package.json `dependencies`, install scripts checked
 *   licence             root package.json `license` (and the LICENSE file)
 *   public codebases    data/precision.json (the corpus; refreshed when published, its date is printed on /precision)
 *   tests               data/site-stats.json `tests.displayPassing` (rounded down)
 *   package size        npm `dist.unpackedSize` of the published version
 *   offline             the `--offline` flag in bin/gatetest.js
 */
export function HomeNumbers() {
  const p = proof.package;
  const figures: { big: string; text: string; src: string }[] = [
    { big: String(QUICK_CHECKS), text: `checks in the quick suite, ${siteStats.suites.full} in the engine's full suite`, src: "site-stats.json" },
    { big: `${SCAN_SECONDS} s`, text: `to scan NodeGoat's ${proof.scan.files} files, median of ${proof.scan.durationRuns} runs`, src: "home-proof.json" },
    { big: String(p.runtimeDependencies), text: `runtime dependencies${p.installScripts ? "" : ", and no install scripts"}`, src: "package.json" },
    { big: "Proprietary", text: "free to run locally via CLI, commercial terms on gatetest.io", src: "LICENSE" },
    { big: String(siteStats.mcpTools.count), text: "tools in the MCP server, free on your own keys", src: "site-stats.json" },
    { big: TESTS_PASSING, text: "tests passing on our own repository", src: "site-stats.json" },
    { big: `${PACKAGE_MB} MB`, text: `unpacked, as published to npm. Node ${NODE_MAJOR} or later`, src: "npm view dist.unpackedSize" },
    { big: "Offline", text: "one flag, and no telemetry or AI call leaves the machine", src: "gatetest --help" },
  ];
  return (
    <section className="hm-section hm-nums" aria-label="GateTest in numbers">
      <div className="hm-in">
        <ul className="hm-plate hm-ngrid">
          {figures.map((f) => (
            <li key={f.text} title={`Source: ${f.src}`}>
              <b>{f.big}</b>
              <span>{f.text}</span>
            </li>
          ))}
        </ul>
      </div>
    </section>
  );
}
