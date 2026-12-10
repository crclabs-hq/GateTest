import sample from "./HeroFakeFixSample.json"; // captured: gatetest --module fakeFixDetector --json (GT-F.53)
export function HeroFakeFix() {
  return (
    <section id="fake-fix" className="hm-scan" aria-labelledby="hm-fakefix"><div className="hm-in"><div className="hm-scan-t">
      <h2 id="hm-fakefix" className="hm-h2">Did the fix fix it, or hide it?</h2>
      <p className="hm-lede">The fake-fix detector reads the diff of a change that claims to fix a bug and flags symptom patches: a skipped test, a weakened assertion, an error swallowed by an empty catch. The pattern engine is deterministic and needs no API key.</p>
      <pre className="hm-term" aria-label="Fake-fix detector output on a fixture diff"><code><span>$ {sample.command}</span>{"\n"}{sample.findings.map((f) => (<span key={f.ruleId + f.line} data-finding>{f.file}:{f.line}  {f.ruleId}{"\n"}  {f.message}{"\n"}</span>))}</code></pre>
      <p className="hm-note">Captured from a fixture commit. These are warnings: the rules are advisory until measured precision proves them, so the gate reads PASSED and prints each one. Add <code>.gatetestignore</code> lines for any you judge wrong.</p>
    </div></div></section>
  );
}
