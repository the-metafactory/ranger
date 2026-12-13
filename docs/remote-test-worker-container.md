# Container worker backend and the verified return bundle

For the separately gated Apple silicon isolation experiment, see [Apple container probe](remote-test-worker-apple.md).

A map can opt in to running its worker passes in the reviewed worker container instead of on the host. `src/remote-test/worker-container.ts` launches that container and `src/remote-test/worker-bundle.ts` moves the source and the returned commits between it and the worktree. Local stays the default: a map without `workerBackend` runs the worker exactly as before.

```yaml
maps:
  - repo: the-metafactory/ranger
    root: 319
    workerBackend:
      kind: container
      configFile: /Users/operator/.private/worker.json
      stateRoot: /Users/operator/.private/worker-state
```

Both paths are absolute and live in operator-local configuration, following the `testBackend` seam. An opted-in map with no machine commit identity refuses the pass; there is no local fallback. The private configuration is a strict `ContainerWorkerConfigSchema` document:

| Field | Meaning |
| --- | --- |
| `version` | `1` |
| `imageReference` | The reviewed worker image, pinned by `sha256` digest |
| `projectId` | The dedicated OpenAI project whose budget admits a Codex pass |
| `credentialFile` | Operator-owned file holding the project API key; read on the host only |
| `socketDirectory` | Operator-owned `0700` directory for the egress proxy's Unix socket |
| `budgetCommand` | Optional host command that prints the normalized project budget snapshot |
| `budgetMaxAgeSeconds`, `timeoutSeconds` | Freshness of that snapshot, and the pass wall clock |

`prepareContainerCodexWorker` admits the pass against the project budget before the engine is called. Missing, stale, unenforced or exhausted budget is an explicit `ineligible` reason and the pass fails; no container starts.

## What the container receives and returns

The host packs the worktree into a source bundle carrying `HEAD` and, when the supervisor fetched one, the base tip as `refs/remotes/origin/<base>`, so a base-merge pass has the upstream commits it needs. The bundle is cached under `stateRoot/source-bundles` and named by the head, the fetched base tip, the base name and the bundle's own `sha256`: a pass from an unchanged tip copies the cached bundle instead of repacking the repository, and the four most recent bundles are kept. A cached file whose bytes no longer match the digest in its name is skipped and repacked, and every pass reads its own copy, so a container that writes to `/work` cannot alter what the next pass clones.

The container clones that bundle into `/work/repo`, checks out the recorded base, and refuses when its `HEAD` is not that base. When the supervisor fetched a base tip, the pass sets `refs/remotes/origin/<base>` to that exact commit and refuses when it is not there, so a base-merge pass merges the commits the supervisor saw, not a ref the bundle named. It starts the loopback bridge from `bridgeProgram`, runs the negative egress probe, and only then starts the agent command built by `containerCodexCommandFor` on the operator-configured model. When the agent exits `0` it reads its `HEAD` and, when that head moved off the recorded base, writes `git bundle create /work/out.bundle <recorded base>..HEAD`; that file is the only commit path back to the host. A pass that commits nothing writes no bundle and reports the recorded base as its head.

## What the host verifies before any existing gate

The worker returns an unfiltered SHA-1 Git bundle. Ranger accepts v2 or v3 headers with a single `HEAD` and unique, valid reference names. The only supported optional v3 capability is a leading `@object-format=sha1`. A malformed reference or unsupported capability is a definitive rejection. An inconclusive Git command leaves the placement unverified.

`verifyReturnBundle` runs before `assertGitUntouched`, `vettedPush` and the tests, and a bundle that fails any check is refused and fails the pass:

1. Its header is a git bundle v2/v3 whose prerequisites parse as commit hashes.
2. Every prerequisite is the recorded base, the `origin/<base>` tip the supervisor fetched for this pass, or an ancestor of one. No ref inside the bundle decides this.
3. `git bundle verify` passes in the worktree.
4. The fetch goes to a random `refs/ranger/quarantine/<uuid>` with `core.hooksPath=/dev/null`, `transfer.fsckObjects=true`, `fetch.fsckObjects=true` and no submodule recursion, and the quarantine ref is deleted afterwards.
5. The fetched tip descends from the recorded base, and every commit in `git rev-list tip ^<recorded base> ^<fetched base tip>` is authored and committed by the `authorEnv` machine identity. Upstream commits reachable from the fetched tip are not rewritten or checked, and the worker's merge commit is in the range.
6. The worktree only fast-forwards to that verified tip, and only when its `HEAD` is still the recorded base.

A transport that reports success but writes no return bundle fails the pass, unless it reports a worker head equal to the recorded base, which is a pass that committed nothing. A return bundle that is not a file fails the pass.

## Container launch invariants

The engine argv is fixed by Ranger, never by the job: `--network=none`, `--pull=never`, `--read-only`, `--cap-drop=ALL`, `--security-opt=no-new-privileges`, the remote-test budget (`--cpus=2`, `--memory=1610612736`, `--pids-limit=256`), a tmpfs `/tmp`, the digest-pinned image, and `--entrypoint=bun` with the isolation bootstrap flags. The created container is inspected before it starts: exactly two bind mounts are allowed, the pass directory at `/work` and the egress socket at `/run/ranger-egress.sock`; anything else refuses the pass. The pass's only egress is that socket, where the host proxy holds the credential; the container environment is `containerCodexEnv()` plus the machine commit identity, never the host environment.

The container prints one `RANGER_WORKER_RESULT` line with its status, the agent exit code, the head it reached and the egress probe record. The host reads that line whatever the container's exit code, so a reason the container reported (`checkout does not match the recorded base`, `egress probe dns`) reaches the operator beside the container's own exit code. The host requires the container to have stopped with exit code `0`, a `ran` status, and a probe record that `egressProbeStatus` reads as ready. Only then is the agent's exit code the pass's exit code.

## What the tests prove, and what they do not

`test/remote-test-worker-bundle.test.ts` covers each verification rule with real git repositories: the accepted two-parent base-merge topology, an upstream-authored commit the fetched tip does not reach, a foreign committer, an unknown prerequisite, a bundle with no prerequisite, a ref carried inside the bundle, the missing and non-file return bundle, a pass that commits nothing, the worker head a bundle-less success must report, and the source-bundle cache, including a cached file whose bytes were replaced under its digest.

`test/remote-test-worker-container.test.ts` drives the transport with an injected engine launcher and checks the argv policy, the mount policy, the image digest, a non-eligible budget, a probe that reached something, an agent failure, an engine start failure, an OOM-killed container, a container that printed no result, the reason a non-zero container carries, and the generated in-container program's syntax and head guard.

These are offline tests. They do not start a container, reach a model service or prove `--network=none` enforcement, the socket bridge or the codex CLI inside the image. Those are live pilot checks: node #598 provisions the lane, runs the egress probes on the Clawbox and measures the pass's stages and memory peak.

## Rootless worker smoke test

Run the following on an idle rootless Podman executor with a locally built, digest-pinned worker image. Use the real Podman binary. The worker maps the invoking account to UID and GID 10001 inside its user namespace so it can write the private work directory without changing its permissions. Remote tests retain their existing caller mapping.

```sh
bun test/probes/worker-container.ts "$WORKER_IMAGE_REFERENCE"
```

The probe exercises the installed Codex CLI with a synthetic upstream. It needs no project key. A paid model pass requires separate operator approval.

When the kernel lacks `memory.peak`, leave the receipt field null. Pair the receipt with the worker container ID, the enforced `memory.max` and `memory.swap.max` values, and the largest observed `memory.current` value from that container's cgroup. Record the sample count and interval. The sampled value is a lower bound and can miss short spikes.
