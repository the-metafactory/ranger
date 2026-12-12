# Recover a remote assignment after a lost reply

Refs #631 and #626. This traces [Ranger at bbb2b5e](https://github.com/the-metafactory/ranger/tree/bbb2b5ef0967d49f6300a696c0c635a2e19be4f7/src/remote-test). Line references below are relative to that directory.

**Look up the saved job on the original executor first.** A lost SSH connection can mean the request never arrived, the job is still running or the result is already durable. A timeout alone cannot distinguish those cases. Preserve the request and keep uncertain work assigned. See [worker status instructions](remote-worker-ssh.md#recover-a-lost-reply).

## Failure matrix

| Interruption | SSH worker | Remote test |
| --- | --- | --- |
| Before acknowledgement | The coordinator saves the request and reserves its scope before sending source. A known failure before submission releases it. After an ambiguous send, a header-only lookup can return no result for both missing and active jobs. Keep the scope pending. | The bus producer saves the staged job and envelope before publishing. Check status over SSH. An explicit retry republishes the same unexpired envelope, message ID and source reference. A publish acknowledgement only confirms submission. |
| After completion, before reply | The executor saves receipt and bundle together. Exact lookup can replay them without launching a second pass. The coordinator saves the receipt before releasing its matching pending row. The status CLI reports a summary and leaves Git untouched. | The ledger replays the terminal receipt. A superseded success can be returned as revoked. Check the executor, job and timing before accepting it. Missing evidence is pending until the deadline, then an infrastructure failure. |
| Duplicate or conflicting delivery | An active duplicate cannot start. A changed request under the same job ID conflicts. A durable refusal stays refused. A newer nonrefused generation on this executor prevents replay of the older result. | Identity checks precede mutation. An active duplicate observes the current attempt. A conflicting job is rejected. A stale attempt token cannot complete its replacement. |
| Cancellation or supersession | Local stop checks the generation and can lose a race with adoption. Stopping local SSH gives no remote cancellation acknowledgement. Lookup using the saved generation can still recover historical evidence. Recheck live authority before adopting anything. | A recorded cancellation or newer generation fences old work at the ledger. Check the fence at launch and completion. A fence alone does not prove a running container has exited. |
| Late result | A late immediate reply cannot complete the exchange. A success crossing the persistence deadline expires. A timely saved result can still be looked up later. Reject a late or superseded bundle at adoption. | A late pass fails receipt validation. An expired job cannot use recovery to gain more time. |
| Executor crash or uncertain cleanup | An active or uncertain ledger row blocks other passes on that executor. There is no automatic worker retry. Stop and reconcile the executor and its resources before considering reassignment. | With the executor stopped, reconcile owned containers and work directories. Recovery allows at most one additional attempt for an eligible interrupted job. Keep its original identity. |

## What releases each reservation

- **Coordinator scope.** The SQLite row belongs to one state root. Release matches scope, job ID and request digest. A known pre-send failure, verified refusal before launch or validated and saved terminal receipt can release it. A conflicting saved receipt cannot. See `worker-ssh.ts:77–146,148–183`.
- **Executor ledger.** The worker validates the request digest, executor, generation, source digest, outcome and returned bundle. It records uncertainty on ambiguous execution errors. The receiver checks source bytes on submission and handles lookup without source. See `worker-receiver.ts:29–85` and `worker-ledger.ts:16–30,71–128`. Test admission, cancellation, completion and restart recovery use a separate ledger in `job-ledger.ts:68–80,126–222`.
- **Physical capacity.** When both accounts use the [shared slot](remote-test-executor.md#one-slot-for-tests-and-workers), cleanup controls release. A worker must finish container, proxy and socket cleanup. A crash can leave the slot held. Neither a free slot nor a cleared coordinator row proves the other has cleared. See `worker-container.ts:317–325,397–406` and `executor.ts:193–226,455–501`.

## Result acceptance and safe retry

Worker status uses the saved request generation (`worker-status.ts:3–20`). The library can return bundle bytes even though the CLI only reports the receipt. A cleared pending row therefore says nothing about whether the checkout advanced. Inspect HEAD, index and working tree after interrupted adoption. The adoption path checks the bundle, lineage, authors, clean base and deadline, with a generation guard around the fast-forward. See `worker-bundle.ts:173–218,234–252,275–300`, `../implement.ts:265–277` and `../stop-node.ts:81–126`.

For tests, distinguish retrying delivery from retrying execution. The bus producer can resend the saved request without restaging HEAD. Only the executor ledger admits another execution after recovery. See `bus-producer.ts:194–256`, `ssh-client.ts:82–110` and `contract.ts:103–105`. Neither path needs a silent local fallback.

For #626, persist the [assignment](placement-reservations.md#proposed-placement-rule) before dispatch where all coordinators can read it. Retain the attempt-to-executor binding after capacity release. Record result recovery separately from Git adoption. Require a definite refusal before launch or authoritative reconciliation before replacing an assignment. An independent coordinator with a different state root and executor ledger can otherwise start duplicate work.

## Reproduce the baseline

The baseline includes lost replies, overlapping lookups and conflicting saved receipts in `test/remote-test-worker-ssh.test.ts:125–147,219–287,345–362`, restart and generation checks in `test/remote-test-worker-ledger.test.ts:37–128`, and cancellation and recovery in `test/remote-test-job-ledger.test.ts:106–182`. Run from the repository root at the pinned revision.

```sh
bun test --timeout=60000 test/remote-test-job-ledger.test.ts test/remote-test-worker-ledger.test.ts \
  test/remote-test-worker-ssh.test.ts test/remote-test-worker-receiver.test.ts \
  test/remote-test-worker-status.test.ts
```

These offline checks exercise ledger and transport behavior. They do not establish cross-machine exclusion, remote process termination after a disconnect or exactly-once Git adoption.

## Offline disconnect experiment for #626

Run `bun test --timeout=60000 test/remote-test-worker-bundle.test.ts -t 'ambiguous send|disconnect before|dropped reply'` on this branch. The fixture uses temporary Git repositories, an in-process SSH substitute and the real worker ledgers.

- Drop the request before delivery. Lookup reports unavailable, a newer submission stays blocked and the peer launches zero times.
- Drop the reply while the peer is paused after admission. Lookup also reports unavailable. The active duplicate cannot start and a newer submission stays blocked. Resume the peer and reject a different executor or altered source digest. The original reservation remains until valid lookup. Duplicate delivery and lookup then return the original result with one launch.
- Drop the reply after completion. Replay and lookup return the same receipt and bundle with one launch.

A test-only transport feeds the recovered bytes through Ranger’s Git checks using the original deadline. The current generation advances by one commit and duplicate adoption fails. A stop request, a replacement generation and an expired deadline each leave the checkout clean at its original HEAD. The experiment controls the client disconnect independently of peer execution. It does not simulate a killed SSH server, add production resume behavior or close the interval between reservation release and Git adoption.
