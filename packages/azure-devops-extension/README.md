# GateTest Azure DevOps Extension

Run GateTest three-state-honest static security and quality checks in Azure Pipelines with native `##vso[task.logissue]` annotations, optional SARIF artifact publishing, and fail-closed completion status.

## Azure Pipelines Usage

Add the task to your `azure-pipelines.yml`:

```yaml
steps:
  - task: GateTestGate@1
    displayName: 'GateTest Security & Quality Gate'
    inputs:
      targetPath: '$(Build.SourcesDirectory)'
      suite: 'quick'
      failOnBlocking: true
      publishSarif: true
```

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `targetPath` | `$(Build.SourcesDirectory)` | Directory to scan. Fails closed (`NOT CHECKED`, exit 2) if missing or unreadable. |
| `suite` | `quick` | GateTest suite to execute (`quick`, `standard`, `full`). |
| `modules` | `""` | Optional comma-separated list of GateTest modules (overrides `suite`). |
| `failOnBlocking` | `true` | Emit `##vso[task.complete result=Failed;]` and exit `1` when blocking findings are detected. |
| `failOnNotChecked` | `true` | Fail closed (exit `2`) when any file or module cannot be checked. |
| `publishSarif` | `false` | Generate `gatetest-results.sarif` and emit `##vso[artifact.upload ...]`. |
| `sarifArtifactName` | `CodeAnalysisLogs` | Azure Pipelines artifact name for uploaded SARIF reports. |

## Logging Commands & Exit Codes

- Every finding is emitted with `##vso[task.logissue ...]` using strict VSO escaping (`%` -> `%AZP25`, `\r` -> `%0D`, `\n` -> `%0A`, `]` -> `%5D`, `;` -> `%3B`) and secret redaction.
- When `publishSarif: true`, the SARIF report is written to an isolated staging directory and uploaded with `##vso[artifact.upload ...]`.
- Completion is strictly three-state-honest:
  - `PASSED` -> `##vso[task.complete result=Succeeded;]` (exit `0`)
  - `BLOCKED` -> `##vso[task.complete result=Failed;]` (exit `1`, or `SucceededWithIssues` / exit `0` when `failOnBlocking: false`)
  - `NOT CHECKED` -> `##vso[task.complete result=Failed;]` (exit `2`)

## License

Proprietary — All rights reserved (GateTest Limited). Subject to the GateTest Terms of Service at https://gatetest.io/legal/terms.
