# Container Codex commands and eligibility

`src/remote-test/worker-codex.ts` supplies the Codex adapter for the container backend. [The container worker backend](remote-test-worker-container.md) integrates it: it admits the pass against the project budget, builds this command and runs it behind the egress bridge. Activating the lane on the Clawbox stays the pilot checkpoint.

`containerCodexCommandFor(config, bridgePort)` returns `codex exec --sandbox danger-full-access` with `approval_policy="never"` and no `--add-dir`. The outer container provides isolation. The model and reasoning effort use the same helper as local `workerCommandFor`.

The `ranger_bridge` custom provider uses the Responses API at `http://127.0.0.1:<bridgePort>/v1`. Its `env_key` names `RANGER_CODEX_BRIDGE_KEY`, whose value is the fixed, non-secret `ranger-bridge-placeholder`. It sets `requires_openai_auth=false`.

`containerCodexEnv()` builds a fresh environment with `HOME=/tmp`, `CODEX_HOME=/work/.codex` and a fixed image PATH. It contains neither `CODEX_API_KEY` nor `OPENAI_API_KEY` and accepts no host environment. The executor must use this environment without spreading the host environment into it. The launcher creates a private Codex home beside the checkout in the disposable work directory before starting the CLI. It mounts no host authentication directory.

## Project budget admission

The host starts `startWorkerEgress` with `agent: "codex"`, its dedicated project API key as `credential`, and the project's `projectId`. Codex proxy options require a project ID. The proxy replaces Authorization and OpenAI-Project and removes client OpenAI-Organization headers. A worker cannot choose the billing project through those headers. The real project ID and credential stay in operator-local configuration.

`prepareContainerCodexWorker` takes the same project ID, bridge port, Ranger config, a required `maxAgeMs`, and a host-owned `readBudget` callback. The caller supplies the budget freshness limit in milliseconds independently of the local Codex quota policy. The callback returns a normalized `CodexProjectBudget` snapshot:

| Field | Meaning |
| --- | --- |
| `projectId` | The dedicated billing project |
| `hardLimitEnforced` | Whether the project's hard spend limit is enabled |
| `limitUsd`, `spentUsd` | Current period's limit and tracked spend in USD |
| `readAt` | Time the host observed this state, in epoch milliseconds |
| `periodStart`, `resetsAt` | Current billing period boundaries, in epoch milliseconds |

The reader runs on the trusted host. It must observe current provider budget state; worker files, returned bundles and receipts are not budget authorities. This adapter does not invent a budget API endpoint or issue an admin credential. The container runner supplies the reader when integrating the backend.

Admission returns `ready` with the command, environment and remaining budget only for a matching project with an enforced limit and a positive balance. The snapshot must be younger than `maxAgeMs` and belong to the current period. Missing, malformed, failed, future-dated, stale, unenforced and exhausted readings return an explicit `ineligible` reason without a command. Admission does not reserve funds. OpenAI enforces the project limit during the pass; the proxy's request and byte ceilings remain per-pass bounds.

Local Codex passes retain `readCodexQuota`, ChatGPT-plan windows and their existing selection policy. Container budget admission neither reads nor writes those quota readings.

## Q1 and Q2 evidence

Q1 follows the principal's 2026-11-29 ruling on node #596: the project budget is the hard spend cap. A documentation probe on 2026-11-30 confirmed the distinction in [OpenAI's spend-limit guide](https://developers.openai.com/api/docs/guides/spend-limits): an enforced project limit returns HTTP 429 with `project_spend_limit_exceeded`, while alerts alone continue traffic. Enforcement can lag tracked spend. The project must have **Enforce a hard limit** enabled. No live project setting was changed and no billable request was made for this build.

`test/remote-test-worker-egress.test.ts` verifies that a simulated provider `project_spend_limit_exceeded` response survives the proxy and bridge as HTTP 429. It verifies forwarding behavior, not OpenAI's billing enforcement.

Q2 follows the principal's placeholder `env_key` ruling. Run the reproducible host-only probe with an installed Codex CLI:

```sh
bun test/probes/worker-codex.ts
```

On 2026-11-30 it passed with `codex-cli 0.172.0`: the generated container command completed against an HTTP loopback bridge, through the Unix-socket proxy, to a fake upstream returning a Responses SSE stream. The upstream received the proxy's synthetic credential and configured project. Codex's environment contained the placeholder and neither API-key variable. The probe uses a private scratch home and adds the host Node launcher directory to PATH because the installed CLI uses a Node wrapper. It removes its scratch files and stops its services before returning.

The probe starts no container and reaches no model service. Worker-image execution and network isolation remain live pilot checks. The probe establishes compatibility with the recorded CLI version; rerun it with the image's selected version before accepting the pilot.
