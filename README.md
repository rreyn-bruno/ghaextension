# Bruno API Tests — GitHub Action

Run [Bruno](https://www.usebruno.com/) API collections in GitHub Actions. Wraps `@usebruno/cli` (`bru run`) with PR annotations, a Job Summary, JUnit/HTML/JSON reports, and artifact upload built in.

## Quick start

```yaml
name: API Tests
on:
  pull_request:
  push:
    branches: [main]

jobs:
  bruno:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4
      - uses: usebruno/bruno-action@v1
        with:
          collection: ./api-tests
          global-env: ci
```

That's it. The action installs the Bruno CLI, runs your collection, generates HTML + JUnit + JSON reports, uploads them as an artifact, posts a summary to the workflow page, and emits inline annotations on the PR for any failed requests or assertions.

## Inputs

### Collection

| Input | Description |
| --- | --- |
| `collection` (required) | Path to the Bruno collection directory. |
| `workspace` | Workspace root, if the collection isn't at the workspace root. Maps to `--workspace-path`. |
| `env` | Collection environment name. Maps to `--env`. |
| `global-env` | Workspace / global environment name. Maps to `--global-env`. |
| `env-file` | Path to a `.bru` or `.json` environment file. Maps to `--env-file`. |
| `env-vars` | Newline-separated `KEY=VALUE` pairs. Each becomes a `--env-var` flag. |

### Filtering & execution

| Input | Description |
| --- | --- |
| `tags` | Comma-separated tags to include (`--tags`). |
| `exclude-tags` | Comma-separated tags to exclude (`--exclude-tags`). |
| `bail` | Stop after first failure. Default `false`. |
| `parallel` | Run requests in parallel. Default `false`. |
| `iterations` | Repeat the collection N times (`--iteration-count`). |
| `data-file` | `.csv` or `.json` data file — routed to `--csv-file-path` or `--json-file-path` based on extension. |
| `delay` | Delay between requests in ms. |
| `tests-only` | Only run requests that have tests/assertions. Default `false`. |

### Security & sandbox

| Input | Description |
| --- | --- |
| `sandbox` | `safe` (default, CLI v3+) or `developer`. |
| `ca-cert-content` | Raw CA cert content. Written to a temp file and passed as `--cacert`. Pass via secrets. |
| `client-cert-config-content` | Raw client-cert config JSON. Written to a temp file and passed as `--client-cert-config`. Pass via secrets. |
| `ignore-truststore` | Use only the provided CA cert. Default `false`. |
| `insecure` | Allow insecure TLS. Default `false`. Don't use in production. |
| `disable-cookies` | Disable cookie persistence. Default `false`. |
| `noproxy` | Disable proxy settings. Default `false`. |

### CLI & reporting

| Input | Description |
| --- | --- |
| `cli-version` | `@usebruno/cli` version to install. Default `latest`. |
| `reporters` | Comma-separated: `html`, `junit`, `json`. Default `html,junit,json`. |
| `reports-path` | Directory to write reports to. Default `bruno-reports`. |
| `skip-headers` | Space- or comma-separated header names to omit from reports. Defaults to `Authorization Cookie X-API-Key X-Auth-Token` to reduce accidental secret exposure in uploaded artifacts. |
| `skip-all-headers` | Strip all headers from reports. Default `false`. |
| `skip-body` | Omit request & response bodies from reports. Default `false`. |

### GitHub integration

| Input | Description |
| --- | --- |
| `annotate` | Emit `::error::` annotations for failures, shown inline on the PR. Default `true`. |
| `job-summary` | Write a markdown summary to the workflow run page. Default `true`. |
| `upload-artifact` | Upload reports as a workflow artifact. Default `true`. |
| `artifact-name` | Artifact name. Default `bruno-report-<run_id>`. |
| `fail-on-failure` | Fail the workflow step on any failure. Set `false` to collect results without failing. Default `true`. |

## Outputs

| Output | Description |
| --- | --- |
| `passed` | Number of requests that passed. |
| `failed` | Number of requests that failed. |
| `total` | Total requests executed. |
| `duration-ms` | Sum of request response times in ms. |
| `exit-code` | Raw exit code from `bru run`. |
| `report-html`, `report-junit`, `report-json` | Paths to the generated reports. |

## Examples

### Workspace layout with global environment

Mirrors the [bruno-automation-demo-workspace](https://github.com/bruno-collections/bruno-automation-demo-workspace) layout:

```yaml
- uses: actions/checkout@v4
- uses: usebruno/bruno-action@v1
  with:
    collection: collections/bruno-automation-demo
    workspace: .
    global-env: ci
    tags: smoke,workflow,release-gate
    env-vars: |
      platform_name=GitHub Actions
      build_id=${{ github.run_id }}
      commit_sha=${{ github.sha }}
```

### Different test sets per trigger

```yaml
- uses: usebruno/bruno-action@v1
  with:
    collection: ./api-tests
    tags: ${{ github.event_name == 'pull_request' && 'smoke' || 'smoke,regression' }}
```

### Mutual TLS via secrets

```yaml
- uses: usebruno/bruno-action@v1
  with:
    collection: ./api-tests
    ca-cert-content: ${{ secrets.API_CA_CERT }}
    client-cert-config-content: ${{ secrets.API_CLIENT_CERT_CONFIG }}
```

### Publish JUnit results as a check

The action writes a JUnit XML report by default. Pair it with [`dorny/test-reporter`](https://github.com/dorny/test-reporter) for a checks-tab UI:

```yaml
- id: bruno
  uses: usebruno/bruno-action@v1
  with:
    collection: ./api-tests

- uses: dorny/test-reporter@v1
  if: always()
  with:
    name: Bruno
    path: ${{ steps.bruno.outputs.report-junit }}
    reporter: java-junit
```

### Don't fail the build — just record

```yaml
- id: bruno
  uses: usebruno/bruno-action@v1
  with:
    collection: ./api-tests
    fail-on-failure: false

- if: steps.bruno.outputs.failed != '0'
  run: echo "::notice::${{ steps.bruno.outputs.failed }} Bruno failures — see summary."
```

## Notes on Bruno CLI v3

Starting with `@usebruno/cli` v3.0.0, the default sandbox mode is `safe`. If your collection uses `require()`, external npm packages, or filesystem access from scripts/tests, set `sandbox: developer`:

```yaml
- uses: usebruno/bruno-action@v1
  with:
    collection: ./api-tests
    sandbox: developer
```

## Developing this action

```bash
npm install
npm run build       # bundles src/ -> dist/index.js via @vercel/ncc
```

`dist/index.js` must be committed alongside source — GitHub Actions runs the bundled file directly, with no install step on the runner.

To test locally against a real collection without publishing:

```yaml
- uses: ./           # references this checkout
  with:
    collection: ./examples/sample-collection
```

## Roadmap

These are deliberately out of scope for v1 but worth tracking:

- **OpenAPI drift detection** — second action mode that runs `bru import openapi --source <url>` and diffs against the committed collection, failing the build on drift.
- **`tags-by-event` mapping** — a YAML map of event name → tags so users don't have to write the ternary themselves.
- **PR sticky comment** — optional comment with the summary, updating in place on subsequent runs.
- **Native check run** — post results directly to the Checks API instead of relying on `dorny/test-reporter`.
- **CLI caching** — cache `@usebruno/cli` install across runs so the install step is near-free.
- **Annotation line numbers** — once Bruno's JSON reporter surfaces line numbers for failed assertions, point annotations at the exact line in the `.bru` file.

## License

MIT
