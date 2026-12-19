# Collect placement capacity

Use this optional one-shot tool before [pool placement](placement-reservations.md). It measures local resources and checks the receiver's physical slot without taking or releasing it. An independent trusted operator or supervisor still verifies isolation, cleanup, service health and test topology for each observation. The tool installs no service, opens no SSH connection and grants no authority to dispatch.

## Prepare a host observation

Run under the non-root worker account on the actual ARM64 host outside the guest. Use a trusted Bun installation with the reviewed Ranger source and frozen dependencies. Keep proof and pool data outside repositories in separate operator-owned private directories with canonical absolute paths. Use mode `0700` for directories and `0600` for files.

Supply one private JSON proof per observation. This example has deliberately expired times.

```json
{
  "hostId": "host-one",
  "executorId": "worker-one",
  "repository": "github:github.com/example/project",
  "capacityDirectory": "/private/worker/slot",
  "observedAt": 1000,
  "validUntil": 21000,
  "isolated": true,
  "cleanupConfirmed": true,
  "healthy": true,
  "topology": "linux-shared",
  "sharedTestSlotVerified": true,
  "worker": {
    "workerCgroup": "/example.slice/worker.scope",
    "hostOverheadBytes": 268435456,
    "workerOverheadBytes": 134217728,
    "workerBusyCores": 0,
    "hierarchyVerified": true,
    "limitsVerified": true
  }
}
```

Match the pool member and the actual receiver directory. Start the clock at the earliest underlying check in epoch milliseconds. Limit validity to 30 seconds from that time or the earliest evidence expiry, whichever comes first. Synchronize clocks. Issue a new observation only after rechecking all facts. Never refresh timestamps on a saved proof.

- Confirm the approved isolation and limits, service readiness and absence of unresolved teardown or ledger uncertainty. Report a failed check as false. Stop on unknown evidence.
- For Linux verify every test and worker ingress shares that exact physical slot. Verify the hierarchy, limits and usage below independently for each observation. The example numbers are illustrative and grant no capacity.
- For Apple remove `worker` and `sharedTestSlotVerified`, use `"topology": "apple-worker-only"` and supply `"remoteTestsDisabled": true` and `"healthUrls": ["http://127.0.0.1:4001/", "http://127.0.0.1:4001/ready"]` with the two actual approved loopback routes. First [verify independent test exclusion](remote-worker-ssh.md#verify-local-ingress). A free slot cannot establish that fact. The collector repeats the receiver's health probes, free-page reading and CPU and VM overhead deductions.

## Linux host and worker checks

Run the collector and receiver under the same non-root account in the exact cgroup v2 path reported by `/proc/self/cgroup` after `0::`. Record that path in `workerCgroup`. Check the full mount and effective CPU sets. Independently verify that the receiver, runtime helpers and actual Podman workload are subject to the measured constraints. A login session, a sibling scope or an unverified runtime parent cannot establish this. If the deployment cannot establish the relationship, withhold the proof.

Measure additional peak memory needed to start and supervise the worker. Include all incremental overhead in `hostOverheadBytes` and the portion charged within the worker hierarchy in `workerOverheadBytes`. Existing charges already enter the readings. Use a conservative upper bound on competing CPU use across the worker hierarchy, including support processes, for `workerBusyCores`. Report zero only with independent evidence. Leave the worker unavailable if any bound, effective limit or placement is uncertain.

- The host must have two online cores left after rounded-up one-minute load. Host memory must cover the additional overhead, 1.5 GiB allocation and 1 GiB reserve. By default use the smaller of `MemFree` and `MemAvailable`.
- The worker must separately have two cores after affinity, parallelism, each ancestor quota and rounded-up competition. At each level the smaller of `memory.high` and `memory.max` less `memory.current` must cover 1.5 GiB and incremental worker overhead. A 1.5 GiB parent already carrying other charges cannot fit the full allocation.
- Set `hierarchyVerified` and `limitsVerified` only after independently confirming the execution path and enforcement, including two cores, 1.5 GiB, zero swap and 256 PIDs for the container. The worker bootstrap checks container-visible limits again before cloning. It cannot see all parent constraints.

### Optional Linux host memory estimate

Set `"hostMemoryPolicy": "guarded-available-v1"` inside the private `worker` proof only when the operator accepts an estimate of reclaimable headroom. Omit the field for the default strict calculation. Either change requires fresh placement. Older collectors and receivers reject the new field.

When available memory exceeds free memory, count half the difference, rounded down in bytes, in addition to free memory. Otherwise use available memory. This discounts the uncertain part of the kernel estimate by half. It does not guarantee reclaim. Never add cache or swap separately. Deduct host overhead once. For example, 1 GiB free and 5 GiB available yield 3 GiB before overhead. With 512 MiB overhead this exactly covers the worker and reserve. The worker account still bears all file cache charges.

The collector and receiver each take two readings at least one second apart, using the lower result for each resource. The full measurement must finish within three seconds and physical memory size must stay constant. Both reads of `/proc/vmstat` must provide unchanged `pgscan_direct`, `pgscan_kswapd`, `pswpin`, `pswpout` and `oom_kill` counters. Missing or malformed counters, scans, swapping, OOM kills or counter resets invalidate the measurement. A quiet interval cannot predict later pressure.

Allow time for both measurements within the original proof window. The importer still times out after two seconds of input. If transport is too slow, finish collecting into a private file before starting import and discard expired readings.

### Receiver verification

For a placed Podman worker add `"linuxCapacity": {"hostId":"host-one","proofFile":"/private/worker/proof.json"}` to the private receiver configuration alongside `executorId`. Use the same private proof as collection. After acquiring the slot, the receiver requires matching identity, directory, timestamps and SHA-256 digest of the parsed proof and repeats the resource check before reading the model credential. The private request carries only the digest and timing of the proof. The digest binds the independently supplied bounds and policy to that observation. Keep proof contents stable through that check. A changed observation requires fresh placement. Completed result lookup does not require a current proof.

An explicitly configured Linux pool receiver refuses new unplaced submissions. Existing ledger lookups remain available.

## Migration

Drain pending work before upgrading the collector, importer, coordinator and receiver together. SSH pool members default to Linux and require `workerFreeCores`, `workerFreeMemoryBytes` and `proofDigest` in `sample.linux`. Older host-only files are ineligible. A newer matching observation can replace an older file. For a verified Apple SSH member set `"capacityKind":"apple"` on the pool member. Unix members already use Apple readings. Leave the Linux receiver field out of Apple configuration. Keep standalone placement defaults and endpoint pins unchanged.

## Collect and import

On each worker run the following with a fresh proof. Capture stdout privately and require a successful exit.

```sh
bun src/capacity-cli.ts collect "$PROOF"
```

Use an independently authenticated, authorized channel bound to that worker to transfer the single JSON result to the coordinator. Keep the local account isolated and locked. Identity fields alone do not authenticate a sender. Never accept results from a guest or a public pipe. On the coordinator, feed that result to the importer's standard input.

```sh
bun src/capacity-cli.ts import "$POOL" "$HANDLE" < "$READING"
```

Import one reading at a time per member. Use dedicated capacity paths separate from configuration, sockets, binaries and ledgers. The importer checks the selected member, requires a strictly newer observation, and atomically replaces the member's private file. It preserves the original expiry and publishes negative observations too. The existing placement policy and final receiver reservation still apply.

## Failure and rollback

Stop submissions on collection, transfer or import failure. A previous file can remain valid until its own expiry. A failure after the atomic rename can leave the new file in place. Inspect the result and wait for expiry before resuming with fresh checks. A leftover `.capacity-import` file blocks publication. Inspect for a running importer and preserve pending evidence before operator reconciliation. Never remove a receiver slot to unblock import.

To roll back, stop collection and imports, drain outstanding work and allow samples to expire. Restore the prior trusted capacity source only after verifying ownership and outstanding reservations. Keep all ledgers intact.

### Offline Linux reclaim replay (#694)

Run `bun test test/linux-reclaim.test.ts` for synthetic examples. The test-only
`checkLinuxReclaim` helper accepts a baseline, a post-reclaim reading and a
confirmation in that order, plus the evaluation time in epoch milliseconds.
Each reading pairs the placement sample with a measurement time, host and boot
identity, worker cgroup, page size, host overhead and raw memory counts in bytes.
Use the same proof and its original validity window throughout. Record the Linux
vmstat counters shown in the fixture at each measurement. Missing counters
invalidate the replay.

The baseline must fail only on host memory. By the second reading both the gain
in free bytes and the increase in file pages reclaimed must cover the initial
shortfall including overhead. Both later readings must independently pass
placement with the smaller of free and available memory after overhead.
A counter decrease or any observed swap, direct scan or OOM kill invalidates
the comparison. Reclaimed pages never add to measured headroom.

This diagnostic assumes trusted, paired inputs. Global counters cannot identify
which process caused reclaim or establish that it is safe to induce pressure.
The helper reports a deficit and page count only. It cannot import evidence,
reserve a slot or start work. Installed admission still requires independent
verification of the hierarchy and overhead and a fresh check under the slot.
