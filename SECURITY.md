# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in GateTest, please report it privately by emailing **support@gatetest.io**.

> GateTest does not currently maintain a separate `security@` mailbox. Emails to `support@gatetest.io` reach the operators who run the service (consistent with our [Privacy Policy](https://gatetest.io/legal/privacy)).

**Please do not open public issues, pull requests, or discussion threads for undisclosed security vulnerabilities.**

## What to Include

To help us investigate and reproduce the issue quickly, please include:

- The affected component or surface (for example: `@gatetest/cli`, `@gatetest/mcp-server`, `gatetest.io` web application, GitHub/Merjax App, or CI integrations).
- The version or commit SHA where you observed the issue.
- Clear reproduction steps or a minimal proof of concept.
- Your assessment of the potential impact and any suggested remediation.

Please **do not** include live credentials, private keys, tokens, or unrelated third-party source code in your email.

## Scope

This policy covers:

- The GateTest CLI (`@gatetest/cli`) and analysis engine in this repository.
- The GateTest MCP server (`@gatetest/mcp-server`).
- The GateTest web application and APIs hosted at `gatetest.io`.
- Official GateTest CI integrations and repository apps maintained in this repository.

## Disclosure Process

- We review incoming security reports, triage severity, and handle confirmed incidents under our internal runbook (`docs/ops/INCIDENT-RESPONSE.md`).
- We work to remediate confirmed vulnerabilities before public disclosure and ask reporters to allow reasonable time for a fix and release before publishing details.
- We do not currently operate a paid bug bounty program.

## Testing Guidelines

When researching or verifying a potential issue, please:

- Test only against your own accounts, repositories, or local installations.
- Avoid destructive actions, denial-of-service testing, automated high-volume scanning against production endpoints, social engineering, or accessing data that does not belong to you.
