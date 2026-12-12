# GateTest Bitbucket Pipe

Run GateTest three-state-honest static security and quality checks in Bitbucket Pipelines and publish native Bitbucket Code Insights reports with inline file:line annotations.

## Usage

Add the pipe to your `bitbucket-pipelines.yml`:

```yaml
pipelines:
  pull-requests:
    '**':
      - step:
          name: GateTest Security & Quality Gate
          script:
            - pipe: registry.gatetest.io/gatetest/bitbucket-pipe:1.64.1
              variables:
                TARGET_PATH: '.'
                SUITE: 'quick'
                FAIL_ON_BLOCK: 'true'
```

## Variables

| Variable | Default | Description |
| --- | --- | --- |
| `TARGET_PATH` | `.` | Directory to scan. Fails closed (`NOT CHECKED`, exit 2) if missing or unreadable. |
| `SUITE` | `quick` | GateTest suite to execute (`quick`, `standard`, `full`). |
| `MODULES` | `""` | Optional comma-separated list of specific GateTest modules (overrides `SUITE`). |
| `FAIL_ON_BLOCK` | `true` | Exit non-zero (`1`) when blocking findings are detected. |
| `FAIL_ON_NOT_CHECKED` | `true` | Fail closed (exit `2`) when any file/module is `NOT CHECKED` or Code Insights publishing fails. |
| `REPORT_ID` | `gatetest-gate` | Bitbucket Code Insights report external ID. |
| `MAX_ANNOTATIONS` | `100` | Maximum annotations uploaded per scan (`0`–`1000`, batched in chunks of 100). |
| `API_BASE_URL` | `http://host.docker.internal:29418` | Bitbucket Code Insights proxy or REST API base URL. |
| `BITBUCKET_COMMIT` | `$BITBUCKET_COMMIT` | Commit SHA for Code Insights upload (provided automatically by Bitbucket Pipelines). |
| `BITBUCKET_REPO_FULL_NAME` | `$BITBUCKET_REPO_FULL_NAME` | `workspace/repo_slug` for Code Insights upload (provided automatically by Bitbucket Pipelines). |
| `BITBUCKET_ACCESS_TOKEN` | `""` | Optional Bearer token when publishing directly to `https://api.bitbucket.org`. |
| `REPORT_OUTPUT_PATH` | `""` | Optional file path to save the generated Code Insights JSON payload. |

## Exit Codes & Three-State Honesty

| Verdict | Code Insights Result | Default Exit Code |
| --- | --- | --- |
| `PASSED` (0 blocking, 0 unparsed, 0 not checked) | `PASSED` | `0` |
| `BLOCKED` (1+ blocking findings) | `FAILED` | `1` |
| `NOT CHECKED` (unparsed files, missing target, CLI error, or API publish error) | `PENDING` | `2` |

## License

Proprietary — All rights reserved (GateTest Limited). Subject to the GateTest Terms of Service at https://gatetest.io/legal/terms.
