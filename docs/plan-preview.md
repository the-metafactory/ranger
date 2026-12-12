# Preview a project allocation

`ranger preview-plan` takes one candidate in one planning period from stdin
and returns a single JSON recommendation. It runs offline, skips the Ranger
configuration and journal, and leaves scheduling, existing forge quotas and
provider selection unchanged. It cannot authorize an exception or dispatch work.
Keep the result private, as it includes the allocation and cost figures supplied.

## Try two synthetic scenarios

```sh
sample='{
  "version": 1, "projectId": "Pdemo", "policyId": "sample-1", "periodId": "2026-W04",
  "targetBps": 4000, "actualBps": 3000, "protectedTime": false, "urgent": false,
  "budgets": {
    "humanMinutes":     { "used": 30, "estimated": 0,  "soft": 60,   "hard": 90 },
    "agentMinutes":     { "used": 80, "estimated": 10, "soft": 100,  "hard": 120 },
    "costMinor":        { "used": 50, "estimated": 10, "soft": 1000, "hard": 1200 },
    "attentionMinutes": { "used": 5,  "estimated": 15, "soft": 20,   "hard": 30 }
  }
}'
printf '%s\n' "$sample" | ranger preview-plan
printf '%s\n' "$sample" | jq '.protectedTime = true | .urgent = true' | ranger preview-plan
```

The first candidate is 1,000 basis points below target, but reaches the soft
attention limit. Expect `lower-priority` with reasons `attentionMinutes:soft`
and `below-target`. The second needs attention in protected time. Expect
`seek-approval` with the additional reason `protected-time`.

## Input and evidence

Use plain decimal integer tokens for all numbers. The command rejects
fractional and exponent notation to prevent rounding or underflow from
turning a positive estimate into zero.

Supply every field exactly once. Duplicate keys make the request invalid. Use opaque, stable identifiers. Project IDs are
a P followed by 1–127 letters, digits, underscores or hyphens. Policy and
period IDs allow the same characters plus dots in 1–128 positions. IDs use
ASCII. The caller resolves periods, policy versions, protected windows and
urgency. Each preview is independent, with no reservations across candidates.

Both shares refer to the same measure, scope and period. Supply whole basis
points (0–10,000) or `null` for unknown. Drift is actual minus target.

For each dimension supply `used`, the current reading, and `estimated`, the
incremental demand of this candidate. Either may be `null`. The policy
supplies both inclusive limits with `soft <= hard`. All quantities and limits
are whole numbers from 0 to 4,503,599,627,370,495 so their sum is exact.

| Dimension | Unit |
| --- | --- |
| humanMinutes | Minutes of direct personal effort during the period |
| agentMinutes | Sum of agent runtime minutes during the period |
| costMinor | Minor currency units in one policy currency, without conversion |
| attentionMinutes | Outstanding minutes of human review or decisions and the new backlog this work would add |

For a valid request the command exits 0. The version 1 `preview` echoes the
identifiers, shares, protected time and urgency. Each assessment records its
dimension, inputs, projected total, state and `noDemand` flag. Reasons list
the relevant pressures in table order, then protected time if relevant,
then the allocation comparison. The projected total or drift is `null`
when either operand is missing.

The first matching rule sets the recommendation.

1. A hard limit or demand on protected time gives `defer`, or
   `seek-approval` for urgent candidates. A single known operand at or above
   the hard limit is sufficient. During protected time, unknown personal or
   attention demand also counts as demand.
2. An unknown applicable reading, estimate or share gives `review`.
3. A soft limit or positive drift gives `lower-priority`.
4. Negative drift gives `raise-priority`. Zero drift gives `maintain`.

For human and attention budgets only, a known zero increment sets
`noDemand`. The assessment stays visible, but that dimension does not
restrict the candidate. Agent and cost limits always apply.

Malformed input, extra fields, unsupported versions, input over 16,384 bytes
or a read exceeding five seconds give exit 2 and
`{"version":1,"kind":"unavailable","reason":"invalid-request"}` without
echoing input.
