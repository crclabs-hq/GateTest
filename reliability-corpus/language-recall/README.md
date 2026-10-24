# Language recall corpus

Planted bugs for the Go, Python, Java and Rust line rules, each taken from a
public write-up and each set beside the safe idiom that most resembles it.
`node scripts/language-recall.js` runs the rules over every case and prints
recall (planted bugs caught) and precision (findings anywhere else) per
language; `tests/language-recall.test.js` holds the floors in
`../language-recall.json` and fails when `website/app/data/language-recall.json`
(the table on `/precision`) differs from a fresh run.

## A case

```
<language>/<case>/
  case.json   title, source {title, url}, optional cwe, bad[], quiet[],
              quietIdiom, and lineRuleLimit for a bug no per-line rule can see
  bad.<ext>   the bug; the line before each buggy line is a comment
              `gatetest-expect: <rule>` naming the rule that must fire there
  quiet.<ext> the safe idiom; any warning or error in it is a false positive
```

These files are scanned, never compiled: a bad and a quiet file may declare
the same function. The whole directory is excluded from GateTest's own
self-scan by `.gatetestignore` (`reliability-corpus/**`).

## Adding one

1. Take the bug from a write-up you can link (a post-mortem, the language's
   documentation, an OWASP cheat sheet, a linter's rule page) and reduce it to
   the smallest file that still shows it.
2. Write the quiet file from the same source: the fix it recommends, or the
   idiom a careless rule would confuse with the bug.
3. Run the script. A miss on a bug a line rule could see is a rule to fix,
   with a control pair in `tests/language-rules-control-pairs.test.js`; a miss
   a line rule cannot see gets a `lineRuleLimit` saying why.
4. `node scripts/language-recall.js --ratchet` and
   `--write-json website/app/data/language-recall.json`, in the same commit.

These fixtures are written alongside the rules, so they bound recall from
below; they do not measure precision on code nobody here wrote. That is
`reliability-corpus/real-world.json`.
