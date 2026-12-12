# What a bid establishes

Refs #623 and #630. Use configured executor identities as the initial allowlist. Let discovery rank eligible candidates. Recheck on the selected machine before reserving capacity or releasing work.

## Reproduce

Use clean Cortex and Myelin checkouts at the revisions below. In each checkout run `bun install --frozen-lockfile`. From the Ranger root, run the following with Bun 1.4.4, substituting your checkout paths.

```sh
bun test/probes/placement-discovery.ts ../cortex ../myelin
```

The probe checks the revisions before loading sibling source. It parses a local Cortex offering and signs two bids using ephemeral Ed25519 keys. It runs entirely in memory. It exercises no deployed federation, reservations or model endpoints.

| Fact | Existing evidence | Owner of the remaining check |
| --- | --- | --- |
| Capability and caller | Cortex `src/common/types/offering.ts` lines 117–166 and 382–405 specify scopes, capability and acceptance policy. | Cortex resolves caller policy. Ranger must bind the verified bidder identity to an approved target. |
| Repository and checks | Cortex `src/conversations/tools/worker-handoff.ts` lines 20–38 carries the brief's repository, scope, checks and budget. | Ranger compares the request with the executor's authorized repository and runtime profile. |
| Runtime, isolation and capacity | Myelin `src/bidding/types.ts` lines 9–27 carries requirements and signed bid fields including load, match and optional constraints. | Ranger needs a current profile and observed free slots per executor. A slot is provisional until reserved. |
| Signature and freshness | Myelin `src/bidding/response.ts` lines 32–45, 70–91 and 99–145 bind bidder, task and signing time. `src/bidding/collector.ts` lines 115–146 check arrival window, task ID, exclusions, duplicates and signature. | The coordinator uses a unique task ID per dispatch round. Ranger checks both signed time and observation time. |

Cortex revision `b08db0cfab1b9532cd8c85d89c25d4d4818d307e`. Myelin revision `d4f8e00e59e22a4f2357e7c51cf53bac6f95eeb3`.

## Observations

Both peers bid for one task. A reports lower load and wins when both qualify. The verifier rejects a modified load or an unknown signer. A valid signature from A still cannot add it to an allowlist containing only B. An empty allowlist gives no winner.

With the same task ID and a prompt delivery, the collector still ranks A first when its signature dates from 2020. Filtering by registration alone failed that case. After checking freshness, B wins. B also wins independently for an old or future observation, wrong repository, wrong runtime, inadequate isolation and zero slots on A.

The probe uses a synthetic operator table indexed by bidder identity and a 120-second freshness window. Those are fixture choices. The table is separate from the signed bid. If observations travel over Myelin, bind executor ID, profile, availability and sample time to the signed round before relying on them. No brief, source or private context belongs in discovery.
