# Apple worker isolation and supervised admission

[Ranger's hardware check](https://github.com/the-metafactory/ranger/issues/668) found that a process rlimit alone left the guest's cgroup process and swap limits unlimited. The [Apple container 1.7.1 CLI](https://github.com/apple/container/blob/1.7.1/docs/command-reference.md) lacks the required controls. The synthetic probe uses [Apple Containerization 0.54.0](https://github.com/apple/containerization/tree/0.54.0) directly. The older CLI adapter and its publication relay remain covered by fixtures. There is no automatic fallback to either the CLI or Podman.

Podman remains the default. Setting `runtime: "apple"` alone refuses execution. The [worker receiver](remote-worker-ssh.md) requires separate operator configuration, a pinned helper and manifest, and a placed request with fresh evidence. The synthetic probe uses its own manifest and a loopback model double.

## Supervised receiver, disabled by default

The [activation checkpoint](https://github.com/the-metafactory/ranger/issues/674) requires independent review and an explicit operator decision. Preparing a configuration does not authorize installing a service, accessing a project key, spending or dispatching work. The [physical prototype](https://github.com/the-metafactory/ranger/issues/668) tested synthetic data. Verify the installed topology separately before enabling placement.

Keep the initiating laptop excluded on the coordinator. Use one dedicated non-admin account on an approved Apple silicon executor. For SSH, restrict access to the reviewed receiver command and trusted coordinator. For a colocated Unix socket, keep the isolated account closed to SSH. Protect configuration outside checkouts in canonical operator-owned directories with mode `0700`, single-link files with mode `0600` and a signed release helper with mode `0500`. Use a short socket directory for Darwin's Unix socket limit. Keep the operator's credential, configuration and ledger out of the guest.

1. Follow the build and disk checks below. Use a separate copy of the manifest with the additional top-level field `"supervised": true`. Pin its exact bytes and the signed helper using lowercase SHA-256 hex. Recheck signatures, dependency revisions, image descriptor and all three artifact hashes after every change. The synthetic launch rejects a supervised manifest.
2. In the private container file set `"runtime": "apple"` and `capacityDirectory`. Keep the existing image digest, project, budget reader, timeout and restricted proxy settings. Use one persistent slot directory per physical host.
3. For a host that also executes tests, add the following optional field to the private receiver file only after authorization. Substitute the two actual loopback endpoints for the application and its contract. Remove the field to disable new Apple launches.

```json
{
  "apple": {
    "enabled": true,
    "helper": "/private/ranger/bin/ranger-apple-probe",
    "helperSha256": "<signed helper sha256>",
    "manifest": "/private/ranger/images/supervised.json",
    "manifestSha256": "<manifest sha256>",
    "testConfigFile": "/private/ranger/test-executor.json",
    "healthUrls": ["http://127.0.0.1:8080/", "http://127.0.0.1:8080/contract"]
  }
}
```

### Choose the host topology

**Shared tests and workers.** Keep `testConfigFile` as shown above. It must identify the [installed test executor configuration](remote-test-executor.md#one-slot-for-tests-and-workers). The executor ID and canonical slot directory must match the worker's. Confirm that both services see the same directory and can reserve it. A sample configuration cannot establish this.

**Worker only.** This option is for a separately approved host with no test executor or other admission path. Choose exactly one entry point, either the [dedicated SSH receiver](remote-worker-ssh.md#worker-only-apple-entry-point) or the [local Unix socket](remote-worker-ssh.md#local-unix-socket-for-a-worker-only-apple-host) for a colocated coordinator. Inside `apple`, replace the `testConfigFile` member with these two members, retaining the helper and manifest pins, enable flag and health URLs.

```json
{
  "workerOnly": true,
  "capacityDirectory": "/private/ranger/capacity"
}
```

For the local socket, also set `"transport": "unix"` inside `apple` beside `workerOnly`. Omit `transport` for SSH and for shared mode. Keep the worker-only file bound to one entry point.

Use the exact same canonical `capacityDirectory` in the private container file. Provide an existing, private, operator-owned directory outside the guest and checkouts. The worker still reserves `ranger-active` atomically. The standard Ranger CLI rejects worker-only configuration. If the host gains a test lane, stop admissions and review the shared topology before resuming.

Both modes check the local slot and two distinct loopback HTTP endpoints. Each endpoint must return HTTP 200 within two seconds with a complete body of at most 64 KiB. Run the receiver without HTTP, HTTPS or ALL proxy environment variables.

The receiver uses free 16 KiB pages from `vm_stat` and deducts rounded-up one-minute load from available CPU parallelism. After reserving one extra CPU and 128 MiB for the VM, two cores and 2.5 GiB must remain. The earlier of local and coordinator expiry applies. Budget admission, atomic slot acquisition and guest isolation checks still apply. The model credential stays on the host. No request can supply a helper, health URL or engine override. The supervisor verifies the returned Git bundle before adoption.

## Verification and rollback

Run `bun test test/apple-receiver.test.ts test/apple-admission.test.ts` for offline refusal, replay, interruption and test executor contention. The receiver tests substitute the local capacity sample and guest process. They cannot prove which configuration an installed service uses.

Installed checks require separate operator authorization. Keep real submissions disabled. Use disposable synthetic inputs and a loopback model double, with no project key, paid request or user data.

- **Shared host.** Check the installed test lane against the intended slot in both directions. Hold the slot with a bounded synthetic worker, then with a bounded test. In each direction verify the owner and require a busy refusal before the competing engine starts.
- **Worker-only host.** Complete the independent ingress audit and negative checks for the selected [SSH](remote-worker-ssh.md#verify-exclusive-ingress) or [local socket](remote-worker-ssh.md#verify-local-ingress) entry. Verify an occupied slot blocks a synthetic worker. Then verify a worker holding the slot excludes a separate reservation. A busy ledger alone cannot prove slot exclusion.

In either mode, confirm application health, no duplicate generation on reconnect, verified Git return and release only after teardown. Stop if anything is uncertain. Passing these checks leaves activation and the trial subject to separate approval.

To roll back, stop new coordinator admissions, drain the current pass and reconcile outstanding receipts. In worker-only mode complete all lookups before removing the receiver's `apple` field, since removal also disables lookup through the dedicated entry. In shared mode remove `apple` while keeping the Apple runtime selected. Confirm fresh submissions are refused and the standard receiver still supports exact receipt lookup. Preserve the ledger and restore the previously reviewed settings only after inspection. Never redirect a pending job to another engine or the laptop.

An interrupted or unacknowledged guest can leave an uncertain ledger entry, a held slot and a private payload. Keep admission disabled. Independently verify account processes, VM teardown, open disk and workspace handles, socket closure and both health checks. Match the reservation to the original attempt and verify its identity has not changed. Quarantine the payload and reconcile that exact owner and ledger under operator control. Never clear a reservation on elapsed time alone.

## Verification before running a VM

Run the Bun fixtures from the Ranger checkout. On Apple silicon with Swift 6.2 or newer, build the helper from the locked sources in a separate preparation environment. Neither test command needs a running VM.

```sh
bun test --timeout=60000 test/apple-*.test.ts test/remote-test-{executor,worker-container,worker-egress}.test.ts
cd ops/apple-probe
swift test -c release --disable-automatic-resolution --jobs 3
swift build -c release --disable-automatic-resolution --product ranger-apple-probe --jobs 3
```

Verify the dependency revisions and sign the reviewed executable with the macOS virtualization entitlement only. Record the resulting binary digest. Stage it under the dedicated account along with trusted local copies of the ARM64 kernel, Apple vminit 0.54.0 OCI archive and reviewed ARM64 worker OCI archive. The probe never installs a service. Ensure the execution environment independently denies external networking for the whole process tree and permits loopback for the synthetic model.

Use canonical absolute paths. Keep the manifest and its parent private to the operator and outside any Git checkout. Each artifact must be a regular single-link file owned by the operator with no group or world writes. Replace these placeholders with independently verified lowercase SHA-256 digests. The image pin refers to the sole descriptor in the worker archive's index. The three archive and file checks hash each full file.

```json
{
  "version": 1,
  "image": "local/worker@sha256:<worker descriptor digest>",
  "kernel": { "path": "/private/probe/vmlinux", "sha256": "<kernel digest>" },
  "initArchive": { "path": "/private/probe/vminit.tar", "sha256": "<init archive digest>" },
  "workerArchive": { "path": "/private/probe/worker.tar", "sha256": "<worker archive digest>" }
}
```

Use the release binary from `.build/release/`. Measure the entire preparation path on the intended host **before sampling capacity**. The command verifies the archives, builds both EXT4 disks and removes its private scratch directory. It starts no VM and creates no reservation.

```sh
"$HELPER" --check-disks "$PRIVATE_MANIFEST" "$PINNED_WORKER_IMAGE"
```

Compare `elapsedMs` with the 30-second admission window. It includes import, init disk, root disk and cleanup. Allow time for capacity sampling, VM startup and the guest handshake as well. If the host cannot fit the work, stop before requesting a slot. A successful `--check` alone only proves archive import. In the [physical check](https://github.com/the-metafactory/ranger/issues/668), debug-mode import took under a second while preparing both disks took over two minutes. The longer offline timing allowance never extends admission or the worker deadline.

## Operator-authorized hardware check

Supply an absolute path to a private JSON file containing `capacityDirectory` (the authoritative shared test slot directory) and `sample` matching `PlacementSampleSchema`. Use real timestamps in milliseconds. The probe caps validity at 30 seconds from observation. Verify colocated services, independent isolation, prior cleanup, availability and idle tests. Deduct the VM overhead of one CPU and 128 MiB before reporting free resources. At least two cores and 2.5 GiB must remain, including 1 GiB of reserve. The reading is an operator assertion. The probe cannot verify which directory other lanes use. A physical machine supplies one shared slot.

```sh
bun test/probes/worker-container.ts "$PINNED_WORKER_IMAGE" --apple "$PRIVATE_CAPACITY_READING" "$HELPER" "$PRIVATE_MANIFEST"
```

1. The automated preflight checks the manifest and paths. During the run the helper hashes and imports the archives once, then rechecks capacity expiry immediately before VM creation and guest start. It boots without a network interface, with a read-only root, a 64 MiB writable tmpfs with nosuid and nodev, an empty private work share and one socket to the path-restricted host proxy. The guest gets a placeholder. The model double uses a synthetic response and no API key.
2. The guest checks UID and GID 10001, all capability sets, no-new-privileges, mounts, loopback and cgroups. It requires two CPUs, 1536 MiB of memory, zero swap and 256 processes. The host waits for a matching challenge before sharing the synthetic bundle, prompt and bridge. The worker waits for the host release marker before running.
3. The synthetic worker must pass the denied network probes, reach the model fixture through the socket, and return the expected marker commit. The supervisor verifies the Git bundle and fast-forward before checking the final tree.
4. Check service health and VM teardown independently. The host requires a clean helper stop and matching proxy identity. A timeout, ambiguous cleanup or lost stop acknowledgement holds the slot. Preserve the private evidence and reconcile before reuse. A successful synthetic run grants no production activation or dispatch authority.
