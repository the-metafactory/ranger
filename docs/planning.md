# Fresh claim planning

Planning is off unless the operator pins evidence on a GitHub map.
`ranger preview-schedule` takes synthetic JSON on stdin (16 KiB maximum).
It ranks a single ordered list before lane selection. It reads no local
configuration or journal, checks no live gates, and never dispatches.

## Try the offline preview

From this checkout, run the example with Bun. The fixture uses only made-up
issues, estimates and project data.

```sh
bun -e '
 import { fixture, at, repo } from "./test/planning-fixture.ts";
 console.log(JSON.stringify({
   version: 1, repo, at, candidates: ["10","11","12"], plan: fixture()
 }));
' | bun src/cli.ts preview-schedule
```

Expect `ordered` to contain 11 then 10. The trail records zero-based indices
before and after ranking. Issue 11 is below target, issue 10 reaches the soft
cost limit and issue 12 reaches the hard cost limit. A held issue has
`after: null`. Replace `fixture()` in the request with `null` for disabled
planning or use `at: at + 60000` to verify all issues are held on expiry.
Invalid requests return `invalid-request` and exit 2.

## Evidence and approval

The operator owns the trust decision. This version has no automatic transport
or credential exchange. Only pin a complete approved Cortex PlanExport with
reviewed estimates. The pin attests to **every byte**, including work
membership, limits, exception approvals and any claim of zero human demand.
A digest checks integrity. It cannot attest to provenance on its own.

The private file is the value of `plan` in the example. Supply exactly these
fields, with no duplicate keys and only plain decimal integer numbers.

- `version: 1`, `approved: true`.
- `handoff` is the entire v1 PlanExport from the private Desk plan endpoint.
  `observedAt` and `expiresAt` are epoch milliseconds. Entries share this
  half-open interval, a policy ID, one approval UUID and a three-letter
  currency. Expiry is at the next planning or protected-time boundary or
  within 60 seconds, whichever comes first.
- Each entry carries `workIds`, `approvalId`, `startAt`, `endAt`, `priority`
  and `preview`. Its preview uses [allocation preview](plan-preview.md)
  fields with a known target, omitting urgency and estimates. It requires a
  `measure` of `humanMinutes`, `agentMinutes`, `costMinor`, `attentionMinutes`
  or `outcomes`. Each share compares that measure's actual and target in
  basis points within one allocation. Missing or unrecognized measures and
  a known share inconsistent with the measured usage invalidate the pin.
  A null actual share holds the claim. All periods
  for one project must contain the same set of work IDs, in any order.
  Exactly one entry per project
  selects the most specific active period with `priority: true`.
- `estimates` holds one row per proposed candidate with `workId`, boolean
  `urgent`, and `estimated` containing humanMinutes, agentMinutes, costMinor
  and attentionMinutes. These are incremental whole minutes and currency
  minor units. Use null for unknown. Work IDs are lowercase SHA-256 of the
  UTF-8 bytes of `JSON.stringify(["github:github.com/owner/repo","10"])`,
  using the exact approved repository spelling and decimal issue string.
- A separately approved urgent exception may supply `protectedExceptionId`,
  a distinct UUID scoped to a single estimate in this pin. It waives only
  protected time. Urgency alone grants nothing.

To opt in, configure `planning.file` with an absolute path on the map and
`planning.sha256` with the lowercase SHA-256 of the file. Use a private
operator-owned regular file outside repositories, mode 0600, one link,
at most 1 MiB. Keep approvals and pins out of source control.

## Decisions and rollback

The walk applies stable priority to walkable fresh candidates. Standard lane
order, placement, veto, VSA, daily cap, worker and spending checks still
apply. A direct `build-now` checks the chosen candidate even with `--force`.
Existing work, resumes and worker budgets are unchanged.

Every applicable period and project can hold a claim. Hard limits include
equality. A missing share, missing work estimate or unknown relevant cost
holds the claim. During protected time, work with human or attention demand
is held unless explicitly excepted. Pinned zero demand on a human dimension
adds no debt there. Zero on both permits unattended work with a
`zero-human-and-attention` receipt. Agent time and cost limits always apply.
Only the most specific active period sets a project's priority. In that
period, a soft limit or above-target share lowers priority and a shortfall
without soft pressure raises it. Ancestors can still hold a claim through
hard limits, protected time or missing evidence. Ancestor soft limits and
share drift appear in the trail without changing priority. The most
restrictive priority across projects wins. Ties retain frontier order.
Weights are +1, 0, −1 and −2 (held).

The private journal records `planning` decisions with pin, phase, weight,
reasons and rank changes for walk candidates. Each share reason includes
its measure, for example `humanMinutes:below-target`. Keep the approved snapshot for
audit. A claim rechecks the file after announcement and consumes one
reservation per approval and observation in the shared journal before the
graph write. Even a lost race consumes that observation. Never reuse the
same evidence across separate journals. Review new observations against
outstanding reservations before approving a fresh pin.

A missing, changed or expired file holds fresh claims on that map. Replace
the file and pin together for another decision. To restore ordinary
scheduling, remove the map's planning section and reload the configuration.
No graph priority was changed. Rollback neither cancels existing workers
nor erases their receipts.
