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
  "sharedTestSlotVerified": true
}
```

Match the pool member and the actual receiver directory. Start the clock at the earliest underlying check in epoch milliseconds. Limit validity to 30 seconds from that time or the earliest evidence expiry, whichever comes first. Synchronize clocks. Issue a new observation only after rechecking all facts. Never refresh timestamps on a saved proof.

- Confirm the approved isolation and limits, service readiness and absence of unresolved teardown or ledger uncertainty. Report a failed check as false. Stop on unknown evidence.
- For Linux verify every test and worker ingress shares that exact physical slot. Run in the worker's effective cgroup hierarchy with the full cgroup v2 mount visible. The reader bounds available CPU parallelism and memory by ancestor quotas and headroom under both memory limits, then subtracts rounded-up one-minute load from CPU capacity. Missing controls or a changed membership prevent collection.
- For Apple remove `sharedTestSlotVerified`, use `"topology": "apple-worker-only"` and supply `"remoteTestsDisabled": true` and `"healthUrls": ["http://127.0.0.1:4001/", "http://127.0.0.1:4001/ready"]` with the two actual approved loopback routes. First [verify independent test exclusion](remote-worker-ssh.md#verify-local-ingress). A free slot cannot establish that fact. The collector repeats the receiver's health probes, free-page reading and CPU and VM overhead deductions.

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

Stop submissions on collection, transfer or import failure. A previous file can remain valid until its own expiry. A failure after the atomic rename can leave the new file in place. Inspect the result and wait for expiry before resuming with fresh checks. A leftover `.capacity-import` directory blocks publication. Inspect for a running importer and preserve pending evidence before operator reconciliation. Never remove a receiver slot to unblock import.

To roll back, stop collection and imports, drain outstanding work and allow samples to expire. Restore the prior trusted capacity source only after verifying ownership and outstanding reservations. Keep all ledgers intact.
