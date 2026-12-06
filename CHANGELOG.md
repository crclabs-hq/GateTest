# Changelog

All notable changes to GateTest (`@gatetest/cli`, `@gatetest/mcp-server`, and the GateTest platform) are documented in this file.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Detailed operational history and archived release notes also live in [`docs/HISTORY.md`](docs/HISTORY.md).

## [Unreleased]

### Fixed
- **Merge-train batch guardrail verification:** Multi-PR `merge_group` batches now evaluate each individual PR merge commit against its parent via `scripts/ci/verify-merge-group-guardrails.mjs`, preventing false `G7:SUBTRACTION` and `G11:PR-SIZE` blocks when individually compliant PRs are batched together while preserving strict single-PR caps on `pull_request` and single-PR previews.

## [1.64.1] - 2026-11-26

### Changed
- Aligned proprietary `LICENSE` and package metadata across `@gatetest/cli` (`1.64.1`), `@gatetest/mcp-server` (`1.3.1`), the VS Code extension, and site copy.
- Aligned hosted Free/Quick Scan module reporting (`syntax`, `dependencies`, `secrets`, `codeQuality`) with three-state honesty (`PASSED`, `BLOCKED`, `NOT CHECKED`).

### Fixed
- Enforced private-repository visibility isolation across scan history, public score endpoints, and badge routes.
- Hardened diff-scoped PR scanning and worker memory isolation.
- Resolved eight customer CLI issues and upgraded Next.js to `16.4.5` (closing `GHSA-mfr8-8qww-v76h`).

## [1.64.0] - 2026-11-17

### Added
- Expanded CI security checks covering cache and artifact poisoning, untrusted OIDC contexts, known-compromised actions, and unrestricted OIDC repository trust.

### Fixed
- MCP `scan_local` formatters report `NOT CHECKED` with an explicit reason whenever a requested licensed module did not run.
- Absence checks on partial trees report `NOT CHECKED` rather than false findings.
- Precision improvements across `fake-fix`, `forensicStub`, `secrets`, Ruby `system-interp`, `retryHygiene`, `webhookPayload`, `prSize`, and `ssrf`.
- Bounded live-scan response reads with explicit deadlines and awaited browser temp-directory cleanup.

## [1.61.1] - 2026-09-14

### Added
- Exposed the `cli` binary entry point alongside `gatetest` in `@gatetest/cli`.
- Added vendor-neutral public copy checks and consolidated platform configuration.

### Fixed
- Resolved false positives on third-party precision corpus fixtures (`django`, `got`, `gin`) and stabilized cross-platform test determinism.
