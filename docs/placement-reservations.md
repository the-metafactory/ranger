# Which machine owns a worker attempt?

[Placement prototype #625](https://github.com/the-metafactory/ranger/issues/625) and [Fleet comparison #633](https://github.com/the-metafactory/ranger/issues/633) separate two decisions. The executor owns its slot. The coordinator must remember which executor owns an attempt. Two machines with independent locks can both accept the same work.

## What to reuse from Fleet

LifeOS [checks readiness and explains each refusal](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/worker.ts#L58-L72). Its [automatic selector](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/worker.ts#L91-L120) skips manual-only machines, puts occasional machines last, then compares placed runs, preference, available room and name. Reuse per-machine reasons and deterministic tie-breaking.

A source trace of [Fleet's room calculation](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/worker.ts#L33-L51) shows why both paths need an executor check. Give an eligible machine two idle cores and 4 GB free. A two-core, 4 GB request fits once. Record that placement one second after the sample. Before a new sample, both free fractions drop from one to zero. Automatic selection skips that machine. Naming it for a different item still passes the selector because the named branch returns before the room check.

Fleet [locks selection and recording together](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/leases.ts#L56-L101) for coordinators sharing a registry. A duplicate live item is refused. Release removes the matching lease ID. [Lease filtering](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/leases.ts#L18-L43) drops a dead holder, a holderless lease at five minutes and any lease at six hours. A read error yields an empty list. Fleet [ties remote execution to SSH](https://github.com/danielmiessler/LifeOS/blob/a90f5f88a70c48fbeb14377b0b11a4a5e4d5de9b/LifeOS/install/LIFEOS/FLEET/lib/worker.ts#L284-L298). Ranger must preserve uncertain work across a disconnect.

## Ranger admission today

At [the shared slot](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/capacity.ts#L8-L31), successful directory creation wins. Both [tests](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/executor.ts#L204-L225) and [workers](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/worker-container.ts#L317-L325) must opt into the same protected directory. A crash leaves it occupied. No timer reclaims it. See [cleanup and recovery](remote-test-executor.md#one-slot-for-tests-and-workers).

The [worker ledger](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/worker-ledger.ts#L71-L127) checks job identity, replays terminal results and blocks new passes on uncertain work. The [supervisor's pending scope](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/worker-ssh.ts#L77-L85) protects submissions sharing one state root. [Lookup](https://github.com/the-metafactory/ranger/blob/c2fd49387baf73117c11f872551cea72f513f114/src/remote-test/worker-ssh.ts#L134-L145) checks the saved executor and generation. Independent supervisors need a shared authority for assignment.

## Proposed placement rule

Apply policy and exclusions first. A named request has one candidate. For automatic requests, filter out manual-only and stale candidates, prefer the requested eligible peer, then break ties by stable executor ID. The first successful reservation wins regardless of request mode. Only an automatic request with a definite refusal before launch can try the next eligible peer. Expiry stops new admission. Release follows confirmed cleanup.

Bind an attempt to one executor durably before dispatch. A duplicate must look up that assignment, including after slot release. If a reply is lost, reconcile the saved job on its original executor. Do not infer capacity from coordinator death or reroute on an unknown outcome.

The [offline prototype](../test/placement-reservation.test.ts) models placement using two local directories and a shared SQLite assignment table. The table is experimental. The current SSH protocol has no separate reservation round trip.

| Race or failure | Observable outcome |
| --- | --- |
| Named A and automatic compete for A | One caller reserves A. The loser sees busy. A new attempt can reserve A after release. |
| Two automatic requests prefer B | One wins B. The other reserves A. A further named request for B sees busy. |
| Request expires while A is held | A late request is refused. Another caller still sees busy until the holder releases. A stale observation cannot admit a new request. |
| Same attempt delivered to different executors | Both local slots can be held. One shared assignment wins. The loser releases its slot and looks up the winner. Replaying after release returns the same assignment. |

Run the offline checks from the repository root.

```sh
bun test test/placement-reservation.test.ts test/remote-test-capacity.test.ts test/remote-test-job-ledger.test.ts test/remote-test-worker-ledger.test.ts
```

These checks cover local concurrency and replay. Live federation, SSH dispatch and model calls remain outside the prototype.
