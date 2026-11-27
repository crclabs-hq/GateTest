/**
 * "How it works": a real sequence, so the steps are numbered by the list.
 * Each step is true of the shipped product (the free scan at /playground,
 * the three answers, the exit code that blocks a merge).
 */
const STEPS = [
  { t: "Point it at your code", d: "Paste a repository or a website address. No account, no card." },
  { t: "Every check runs", d: "Checks read your code the same way every time, so the result does not change between runs." },
  { t: "You get three answers", d: "Passed, found with the exact line and a fix, or not checked and named. Never a silent pass." },
  { t: "The gate holds the merge", d: "A blocking finding fails the run, so the commit does not ship until it is fixed." },
];

export function HomeHow() {
  return (
    <section id="how" className="hm-section hm-how" aria-labelledby="hm-how-h">
      <div className="hm-in">
        <h2 id="hm-how-h" className="hm-h2">From address to verdict in one pass.</h2>
        <ol className="hm-steps">
          {STEPS.map((s) => (
            <li key={s.t} className="hm-plate">
              <h3>{s.t}</h3>
              <p>{s.d}</p>
            </li>
          ))}
        </ol>
      </div>
    </section>
  );
}
