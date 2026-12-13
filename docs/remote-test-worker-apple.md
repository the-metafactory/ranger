# Apple worker isolation probe

[Ranger's hardware check](https://github.com/the-metafactory/ranger/issues/668) found that a process rlimit alone left the guest's cgroup process and swap limits unlimited. The [Apple container 1.7.1 CLI](https://github.com/apple/container/blob/1.7.1/docs/command-reference.md) lacks the required controls. The synthetic probe uses [Apple Containerization 0.54.0](https://github.com/apple/containerization/tree/0.54.0) directly. The older CLI adapter and its publication relay remain covered by fixtures. There is no automatic fallback to either the CLI or Podman.

Production refuses `runtime: "apple"` before reading a model credential or starting an engine. Podman remains the default container engine. Only the isolated synthetic probe supplies a Swift helper and loopback model double.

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
