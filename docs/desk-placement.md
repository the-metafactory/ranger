# Placement observations for Desk

Ranger can include a separate `placement` object in the read-only loopback response to `GET /api/state`. Version 1 contains `generatedAt` in UTC and an `observations` array. Missing, expired or malformed coverage means unavailable. Only a complete fresh reading can establish an empty view. The [synthetic example](../test/fixtures/placement-v1.json) uses a fixed clock. Advance all timestamps together when replaying it.

Each observation carries a digest of the scoped request, a selection mode, target decisions, a state and a receipt result. The coordinator releases only explicitly supplied aliases. The SSH map default has no display alias or capacity measurement. A sample carries its own observation time and validity deadline in epoch milliseconds. An expiry alone cannot establish age. Slot ownership and confirmed cleanup require separate matching executor evidence. Project spend can appear only in a released fresh project reading, never as a cost attributed to a job. The current SSH protocol carries none of those resource readings.

## What the evidence means

| State | Evidence |
| --- | --- |
| assigned | The coordinator has reserved the attempt. This alone cannot prove that a process is active. |
| refused | Admission refused the request or the coordinator confirmed it did not send the job. A refusal before an attempt has no attempt or session identity. |
| disconnected | The exchange ended ambiguously. The assignment stays on the original executor. |
| awaiting-verification | The saved receipt matches its request. Adoption and independent verification are separate observations. |
| failed | A validated receipt records a nonzero exit, or the supervisor definitively rejects the matching Git return before adoption. Cleanup evidence remains independent. |
| cancelled | Ranger recorded a stop request. Remote cleanup remains unknown without separate confirmation. |
| verified | The supervisor adopted the returned revision and recorded passing tests on that revision under the same ownership. |
| unknown | The facts cannot establish the current outcome. |

Cortex must authorize the local principal, check the generation, correlate the attempt and session with Live work when present, and replace local identifiers before display. A recovered receipt cannot establish adoption. A handover cannot carry a prior session's success into the new session. Wall receives no worker address, local path, command, raw error, journal key or source revision.
