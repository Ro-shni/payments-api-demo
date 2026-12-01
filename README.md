# payments-api-demo

A small, **synthetic** payments service for the [Antibody](https://github.com/Ro-shni/Antibody) demo (Codegeist 2026). No real company code or data.

It has a known reliability bug: `src/gateway.js` calls the card provider with **no timeout** and **retries immediately**, so a slow provider pushes p99 latency past 2s (alert `PaymentsHighLatency`). That's the incident Antibody keeps seeing.

## The loop this repo demonstrates

1. Antibody spots the repeat incident in Jira and suggests a fix.
2. **Fix with Claude Code** creates a Jira ticket labelled `antibody-autofix`. A Jira Automation rule sends it here as a `repository_dispatch`.
3. [`antibody-autofix`](.github/workflows/antibody-autofix.yml) runs Claude Code, which opens a PR named after the ticket key. It never merges.
4. [`CI`](.github/workflows/ci.yml) runs the tests. [`antibody-report`](.github/workflows/antibody-report.yml) sends the PR state to Antibody: open, CI passed, approved, merged.
5. A person reviews and approves, then merges (branch protection requires CI and one approval).
6. [`deploy`](.github/workflows/deploy.yml) waits for approval on the `production` environment, deploys (simulated), and reports the shipped Jira keys. Antibody marks the fix **Shipped (verified)**.

## Setup

Secrets: `ANTHROPIC_API_KEY`, `ANTIBODY_WEBHOOK_URL`, `ANTIBODY_WEBHOOK_SECRET`.

Install the [Claude GitHub App](https://github.com/apps/claude) on this repository. PRs opened with the default `GITHUB_TOKEN` don't trigger CI.

## Run locally

```sh
npm test
npm start   # POST /payments {"id":"ord-1","amountCents":1999}
```
