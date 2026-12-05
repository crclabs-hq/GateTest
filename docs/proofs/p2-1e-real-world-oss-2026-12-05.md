# P2.1e Real-World OSS Precision Audit — Wave 5 (Go & Rust, 2026-12-05)

Independent real-world OSS audit under ADR-034 §3 covering **117 distinct fresh public GitHub repositories** (zero overlap with `reliability-corpus/holdout/list.json`, `reliability-corpus/real-world.json`, `P2.1`, `P2.1b`, `P2.1c`, or `P2.1d`).

## Root-Cause FP Fixes Shipped Before Promotion

1. **`go:http-no-timeout` (`src/core/language-rules/go.js`)**: Rejected method calls on struct fields (e.g. `s.http.ListenAndServe()`) and zero-argument `ListenAndServe()` calls, eliminating the false positive discovered on `iamkaroko/tx-processor` (`internal/server/server.go:42`).
2. **`rust:unsafe-block` (`src/core/language-rules/rust.js`)**: Accepted case-insensitive `// Safety:` comments (matching Clippy `undocumented_unsafe_blocks`), `// SAFETY:` on the opening line inside `unsafe {`, multi-line statement headers (`let ok =\n  unsafe { ... }`), and immediately contiguous `unsafe` lines sharing a grouped `// SAFETY:` comment.

## Audited Rules

| Rule | TP | FP | Total (capped 5/repo) | Distinct Repos | Result |
| :--- | ---: | ---: | ---: | ---: | :--- |
| `go:http-no-timeout` | 78 | 0 | 78 | 39 | **PROVEN** (Wilson LB >= 0.95) |
| `rust:unsafe-block` | 274 | 2 | 276 | 78 | **PROVEN** (Wilson LB >= 0.95) |

Two borderline Rust `unsafe` blocks (`hsivonen/encoding_rs` `src/handles.rs:107` and `madebyaris/native-cli-ai` `crates/core/src/tools/app_input.rs:356`) are honestly retained as `false_positive` verdicts.

Full pinned repository list and SHA evidence: `docs/proofs/p2-1e-real-world-oss-2026-12-05.json`.
