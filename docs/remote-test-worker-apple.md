# Apple container isolation probe

[Ranger #667](https://github.com/the-metafactory/ranger/issues/667) adds an offline-tested adapter for a synthetic repository. Production refuses `runtime: "apple"` before reading a model credential or starting an engine. Only the probe injects both the Apple launcher and a loopback model double. Podman remains the default container engine. An Apple refusal ends the pass.

## What the fixtures exercise

Run from the Ranger checkout with Bun and Git.

```sh
bun test --timeout=60000 test/apple-worker-probe.test.ts test/remote-test-{executor,worker-container,worker-egress}.test.ts
```

The fixtures simulate inspection, launch, interruption and cleanup. Local sockets exercise the generated guest bridge, concurrent HTTP requests and denied routes. These tests provide no evidence about a physical VM.

The adapter targets the [Apple container 1.7.1 CLI](https://github.com/apple/container/blob/1.7.1/docs/command-reference.md). Treat a different JSON or flag contract as unsupported until reviewed. The launcher does not install or pin the binary.

1. Inspect a local digest-pinned linux/arm64 worker image. Create a stopped worker with a unique name and job label. Check the image, command, nonroot identity, dropped capabilities, read-only root, private work mount, tmpfs, resource settings, disabled network and single socket publication before attaching.
2. Apple publishes a guest listener to the host through [outbound socket forwarding](https://github.com/apple/container/blob/1.7.1/Sources/Services/RuntimeLinux/Server/RuntimeService.swift). The host connects to that publication. A guest bridge pairs connections with guest loopback clients. Requests pass through the existing path-restricted proxy to a synthetic upstream. The probe uses a placeholder. No home, SSH agent or host proxy socket is mounted.
3. The synthetic command checks guest identity, capabilities, no-new-privileges, root mount, loopback-only interfaces and cgroup limits before making a marker commit. The normal return-bundle checks verify adoption. Production needs proof of enforcement before exposing any real source or prompt.
4. Shut down the relay, recheck ownership, force-delete the worker and check the full list and socket disappearance. Ambiguous creation, changed identity or uncertain cleanup keeps the physical slot unavailable. Reconcile independently before clearing a reservation.

## Physical verification remains gated

[Issue #668](https://github.com/the-metafactory/ranger/issues/668) requires explicit operator approval. Use a dedicated account on Apple silicon with no secrets, a reviewed executable on PATH, a preloaded worker image, kernel and init image, and external network access denied independently. The [runtime prepares kernel and init artifacts separately](https://github.com/apple/container/blob/1.7.1/Sources/Services/ContainerAPIService/Client/Utility.swift). Local image inspection alone cannot rule out registry access.

Supply an absolute path to a private JSON file containing `capacityDirectory` (the existing absolute shared test slot directory) and `sample` matching `PlacementSampleSchema`. Use actual millisecond timestamps, with validity capped at 30 seconds from observation. Verify service health, test environment isolation, prior cleanup, availability and idle tests. Report free cores and memory **after** subtracting VM overhead. At least two cores and 2.5 GiB must remain, including 1 GiB of reserve. The reading is an operator assertion. The probe cannot measure host health or establish that a directory is the authoritative slot. One physical machine supplies one shared slot.

```sh
bun test/probes/worker-container.ts "$PINNED_WORKER_IMAGE" --apple "$PRIVATE_CAPACITY_READING"
```

The guest must show a two-core quota, 1.5 GiB memory ceiling, zero swap and a 256-process cgroup limit. The CLI's nproc rlimit does not establish a cgroup limit. No-new-privileges, cgroup visibility and enforcement, mount permissions, publication timing, artifact availability and interrupted teardown all require hardware evidence. Missing evidence fails the probe. Even a passing marker needs independent host observations and a reviewed activation change before live use.
