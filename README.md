# payments-api-demo

A small, **synthetic** payments service for the [Antibody](https://github.com/Ro-shni/Antibody) demo (Codegeist 2026). No real company code or data.

Its first incident (ANTIBODY-7, alert `PaymentsHighLatency`): `src/gateway.js` called the card provider with no timeout and retried immediately, so a slow provider pushed p99 past 2s. ANTIBODY-9 fixed that with timeouts, bounded retries and a circuit breaker; the RCA demo below brings the alert back.

## The loop this repo demonstrates

1. Antibody spots the repeat incident in Jira and suggests a fix.
2. **Fix with Claude Code** creates a Jira ticket labelled `antibody-autofix`. A Jira Automation rule sends it here as a `repository_dispatch`.
3. [`antibody-autofix`](.github/workflows/antibody-autofix.yml) first has Claude Code run a **read-only root-cause analysis** with the `antibody-rca` MCP server in [`.antibody/`](.antibody): metrics, logs, dashboards and recent deploys around the alert time. Only a `code_fix` verdict goes on to a fix: Claude Code opens a PR named after the ticket key, with the RCA in its body. It never merges. The verdict shows on the fix in Antibody.
4. [`CI`](.github/workflows/ci.yml) runs the tests. [`antibody-report`](.github/workflows/antibody-report.yml) sends the PR state to Antibody: open, CI passed, approved, merged.
5. A person reviews and approves, then merges (branch protection requires CI and one approval).
6. [`deploy`](.github/workflows/deploy.yml) waits for approval on the `production` environment, deploys (simulated), and reports the shipped Jira keys. Antibody marks the fix **Shipped (verified)**.

## The RCA demo (synthetic)

Commit `c0186cd` ("perf: retry the payment provider harder") is a **deliberate, synthetic regression**: 5 attempts, no backoff, 3s timeout. The evidence in [`.antibody/rca-data/`](.antibody/rca-data) is synthetic too, with times relative to the alert:

| Scenario | Evidence | Expected verdict |
|---|---|---|
| `default` | 1.5.0 (`c0186cd`) deployed 42 min before the alert; provider calls per payment 1.1 → 4.6; provider error ratio unchanged; logs show 5-attempt chains with no backoff | `code_fix`: restore bounded retries with backoff |
| `outage` | no deploy in the window; card provider error ratio 4% → 62%; status page reports an outage; breaker serving 503s as designed | `no_code_fix`: no PR |

Run `outage` after the fix is merged (the code then matches its evidence). Run by hand: Actions → antibody-autofix → Run workflow, with the fix ticket key, a summary, the brief and the scenario.

Real services point `.antibody/rca.json` at Prometheus, Elasticsearch, Grafana and git instead; see Antibody's `docs/autofix/README.md`.

## Setup

Secrets: `ANTHROPIC_API_KEY`, `ANTIBODY_WEBHOOK_URL`, `ANTIBODY_WEBHOOK_SECRET`.

Install the [Claude GitHub App](https://github.com/apps/claude) on this repository. PRs opened with the default `GITHUB_TOKEN` don't trigger CI.

## Run locally

```sh
npm test
npm start   # POST /payments {"id":"ord-1","amountCents":1999}
```
