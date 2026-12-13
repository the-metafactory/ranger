# Run one map’s Codex worker over SSH

Maps without `workerBackend` keep local execution. An opted-in map sends a committed Git bundle and the worker brief to one approved executor over SSH. Ranger keeps control of Git adoption, checks, review and push. A refusal or disconnect stops the pass without local fallback.

**Live provisioning, credentials, spending and activation require the [Clawbox pilot checkpoint](https://github.com/the-metafactory/ranger/issues/598).** The examples below use placeholders. Keep private configuration and evidence outside Git. Use absolute paths, operator-owned regular files with one link and mode `0600`, and pre-existing operator-owned directories with mode `0700`. Keep the two machines’ state directories separate.

## Operator configuration

On the coordinator, add this block only to the selected map in the private Ranger configuration. The map needs a machine commit identity.

```yaml
workerBackend:
  kind: ssh
  configFile: /private/ranger/target.json
  stateRoot: /private/ranger/submissions
```

The coordinator’s `target.json` names an existing SSH alias and two paths on the executor.

```json
{
  "target": "worker-pilot",
  "remoteCli": "/opt/ranger/bin/ranger",
  "remoteConfig": "/private/ranger/receiver.json",
  "executorId": "pilot-1",
  "repository": "github:github.com/example/project",
  "timeoutSeconds": 3600
}
```

Pin the SSH host key and verify noninteractive access. Ranger disables agent and port forwarding, PTY allocation and connection sharing. For the standard receiver, the reviewed executable must support `remote-test worker-stdio --config` from a neutral working directory. Restrict access to trusted submitters. The receiver checks the declared repository and executor. A digest alone cannot establish repository origin.

On the executor, `receiver.json` selects one private ledger and the container configuration. Use one state root per executor. Omit `substrates` for Ranger defaults.

```json
{
  "executorId": "pilot-1",
  "repository": "github:github.com/example/project",
  "stateRoot": "/private/ranger/passes",
  "configFile": "/private/ranger/container.json"
}
```

The default `container.json` selects a reviewed image already available to rootless Podman. Replace the example digest, project and paths before activation. The [Apple receiver](remote-test-worker-apple.md) has separate opt-in, capacity and isolation requirements.

```json
{
  "version": 1,
  "imageReference": "localhost/worker@sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
  "projectId": "proj_example",
  "credentialFile": "/private/ranger/project-key",
  "socketDirectory": "/private/ranger/sockets",
  "budgetCommand": ["/opt/ranger/bin/read-project-budget"],
  "budgetMaxAgeSeconds": 300,
  "timeoutSeconds": 3600
}
```

The project key stays on the executor behind the [egress proxy](remote-test-worker-egress.md). The budget command must print a fresh [project budget snapshot](remote-test-worker-codex.md#project-budget-admission) for the same project with an enforced limit and remaining funds. Both timeout settings accept 60–7200 seconds and default to 3600. An earlier supervisor deadline still applies.

The coordinator keeps placement decisions in its private worker submission database. Coordinators must share the same state root to enforce the same assignment. A configured SSH backend records the map default. An attempt keeps its executor across sequential passes and session changes. A later attempt gets a new identity. Local journal identifiers stay on the coordinator. The worker still receives the existing strict request.

The coordinator reserves one pending job per node scope. The executor admits one pass at a time and fences superseded generations within that scope. Replaying the identical job can recover a terminal result. Changing any request field under the same job ID causes a conflict.

## Worker-only Apple entry point

An approved Apple host dedicated to workers can use the [worker-only receiver configuration](remote-test-worker-apple.md#choose-the-host-topology). The standard CLI rejects that configuration. Shared test hosts keep the standard receiver and `testConfigFile`.

Use pinned Bun 1.3.14 in an isolated checkout of the reviewed revision. This build produces a local binary only.

```sh
bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  src/remote-test/worker-only.ts --outfile ranger-worker-only
```

For an authorized installation, the operator fixes the SSH forced command and both arguments in this exact order. Use canonical absolute paths. The receiver file must be an operator-owned, single-link regular file with mode `0600` in a private `0700` parent outside checkouts. Keep the binary and command policy protected from modification by submitters.

```text
/opt/ranger/bin/ranger-worker-only --config /private/ranger/receiver.json --cli /opt/ranger/bin/ranger
```

Here `--config` matches the coordinator's `remoteConfig`. The value of `--cli` is the coordinator's `remoteCli` command label. The forced entry handles the worker protocol itself. It accepts only an exact match for the `SSH_ORIGINAL_COMMAND` that [`sshInvocation`](../src/remote-test/ssh-client.ts) generates for `worker-stdio`. With the example paths, the literal value includes the single quotes.

```text
'/opt/ranger/bin/ranger' 'remote-test' 'worker-stdio' '--config' '/private/ranger/receiver.json'
```

Trust only the original command set by `sshd`. Ensure no `AcceptEnv` rule admits client variables for this account. Disable user-controlled environment files and startup scripts. Never evaluate the original command in a shell. Both submission and exact lookup use this same command. Only the header and optional bundle travel on standard input.

### Verify exclusive ingress

Run `bun test test/worker-only.test.ts test/apple-receiver.test.ts` offline. The compiled fixture checks the exact command against a recorded synthetic refusal. The receiver fixtures exercise slot contention and replay. The worker-only flag cannot establish which other services or accounts can accept jobs on an installed host.

Before activation, obtain separate authorization for installed checks. Keep real dispatch disabled and use only synthetic data. Record the reviewed revision, binary digest, check outcomes and independent reviewer decision. Keep private paths, identities, keys and payloads out of the report.

1. Have an independent reviewer confirm the effective SSH policy forces the pinned binary and fixed arguments for every allowed login. Restrict access to the trusted coordinator. Exclude interactive shells, subsystems, forwarding, alternate keys or accounts that bypass the command, and environment overrides.
2. Audit the host for other worker and test entry points, including SSH commands, bus consumers, background services, scheduled jobs and local launchers. Confirm there is one receiver, one ledger and one physical slot. Stop if the inventory is incomplete or another path can admit work.
3. Confirm the exact command can retrieve a previously recorded synthetic outcome without starting an engine. Verify refusals for an absent command, shell request, `serve-stdio`, a changed label or config path, extra arguments and altered quoting. Check the standard CLI refuses the worker-only file. Require refusal before a job is admitted or an engine starts. Then follow the [topology and cleanup checks](remote-test-worker-apple.md#verification-and-rollback).

For rollback, pause new dispatch, drain admitted work and resolve outstanding lookups before removing `apple` or the forced entry. Either removal disables lookup through this entry. Preserve the ledger and any unresolved reservations. Keep the host disabled until reconciliation and a new operator decision.

## Pilot checks

1. Use one disposable map and one small, reversible change. Confirm an unconfigured map stays local. Keep clocks aligned. The JSON header including the brief and newline must fit 64 KiB. Each Git bundle is limited to 64 MiB. Allow for Git history and the receiver’s 60-second input window.
2. Verify that DNS, direct TCP and forge probes fail and the model probe succeeds. Check the [verified return path](remote-test-worker-container.md) against the original worktree head and machine author. A changed head needs a matching bundle.
3. Compare the private receipt with the saved request. Check job, generation, executor, source and return digests, worker head, exit code and egress counts. The single worker container is limited to two CPU cores, 1.5 GiB and 256 PIDs. `peakMemoryBytes` covers its cgroup only. Measure aggregate usage separately.
4. Inspect startup, clone, bridge and probe readiness, worker and return-bundle creation times in milliseconds. This path has no separate dependency install. `dependencyMs` is null, as is `returnMs` when no bundle was built. Missing measurements remain unknown. Time SSH transfer and end-to-end latency separately.

For a blocked implementation, the worker leaves HEAD unchanged and writes an uncommitted report. Ranger validates the reason and resume condition and routes the private receipt through the usual prerequisite or ruling workflow. A report cannot request an upstream release. Status output includes `"blocked": true` and omits the report. Treat a stopped SSH client as an uncertain remote outcome.

Upgrade the executor before the coordinator. New coordinators send `"acceptsBlockedReport": true` for SSH implementation passes. Research passes keep the original request format. Older executors reject this field. When an older coordinator omits the field and a worker blocks, the upgraded executor returns a version 1 failure receipt with code 1 and no report. Inspect the failed pass before scheduling new work.

Keep the matching executor version available until outstanding passes have been reconciled. Keep saved requests unchanged during recovery. The request digest binds the opt-in, and adding or removing it invalidates lookup. Ranger rejects any blocked report returned for a request that did not opt in.

### Adoption and interrupted checkouts

Preparation, submission and the Git fast-forward share one deadline. After a merge attempt, Ranger allows up to 30 seconds to check the result. Cleanup has its own timeout. Research returns must contain only a regular `findings.md` at the repository root. During adoption Ranger holds a per-node file lock that Git inherits. On macOS and Linux the lock releases when the last descriptor closes. Empty lock files remain in the journal’s adjacent `.generations` directory. Leave them in place while Ranger runs. A stop refused during adoption must be retried if still needed. Reconcile HEAD, the index and the working tree before resuming an interrupted Git update.

## Recover a lost reply

Use the job UUID from the diagnostic or the coordinator’s `<uuid>.request.json` in place of the example below. That private file includes the brief. Pause dispatch for this node before lookup.

```sh
ranger remote-test worker-status --config /private/ranger/target.json \
  --state-root /private/ranger/submissions --job f0e583bb-8123-43fb-b743-4d7c785d20df
```

The placement record survives release. A pending record means delivery may be uncertain. A saved receipt says nothing about Git adoption, independent verification or slot cleanup. A refusal recorded before an attempt exists has its own request identity. The ledger can store an explicit capacity sample time and validity deadline separately. The single-target SSH path supplies neither. The [opt-in pool](placement-reservations.md#opt-in-ssh-admission) records fresh operator samples and requires a shared executor slot.

Lookup requires a matching placement or a matching legacy reservation digest. Ranger retains that digest when it releases an older pending reservation, so a later lookup can recover the same result. A standalone request file without this evidence cannot authorize a connection. For a historical request released before this upgrade, preserve the local files for reconciliation.

Lookup sends only the saved header. A successful reply can include the entire return bundle, up to 64 MiB before base64 encoding. Ranger verifies the digest before releasing the reservation and discards the bundle after lookup. It never starts a worker or applies commits. A verified reply saves `<uuid>.receipt.json` privately and clears the matching reservation. The printed summary omits the executor ID, upstream host, logs and bundle.

- Exit 0 means the worker reported success. Verify adoption separately. Exit 1 with a receipt means the pass failed.
- `Worker request refused before launch.` means the executor declined this job. Correct the cause before allowing a new pass.
- Treat other failures without a receipt as unresolved. A timeout or disconnected client cannot establish cancellation. Retry status for that UUID only. Preserve `worker-submissions.sqlite` and the executor’s `worker-passes.sqlite`. An active or uncertain pass can retain the slot across restarts. Have the operator reconcile container, proxy, scratch cleanup and worktree state before resuming. Never delete reservations or launch a replacement to bypass uncertainty.

For rollback, pause new work, reconcile outstanding passes, restore the previous map block or remove it to restore local execution, then reload Ranger’s configuration. Retain the private evidence for review.

When workers and tests share a machine, follow [shared capacity setup and recovery](remote-test-executor.md#one-slot-for-tests-and-workers) before enabling either executor.
