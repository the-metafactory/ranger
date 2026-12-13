# Run one map’s Codex worker over SSH or a local Unix socket

Maps without `workerBackend` keep local execution. An opted-in map sends a committed Git bundle and the worker brief to one approved executor over SSH or, for a colocated Apple pool member, through an authenticated Unix socket. Ranger keeps control of Git adoption, checks, review and push. A refusal or disconnect stops the pass without local fallback.

**Live provisioning, credentials, spending and activation require the [Clawbox pilot checkpoint](https://github.com/the-metafactory/ranger/issues/598).** The examples below use placeholders. Keep private configuration and evidence outside Git. Use absolute paths, operator-owned regular files with one link and mode `0600`, and pre-existing operator-owned directories with mode `0700`. Keep coordinator and receiver state separate even when both accounts run on one machine.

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

## Local Unix socket for a worker-only Apple host

Use this transport only when the coordinator and an isolated worker account share one approved physical machine. Keep the worker account locked against interactive and SSH login. The coordinator still schedules an explicit pool member. It cannot run the worker in its own account or fall back to the initiating laptop.

Keep `workerBackend.kind: ssh`, add `pool: true` under `workerBackend` and point `configFile` at a private [placement pool](placement-reservations.md#opt-in-ssh-admission). The example keeps the SSH executor as default. Replace every placeholder, including the numeric receiver UID. Use distinct physical hosts, one submission database across maps and a fresh capacity sample per member. A pool supports at most one local member. Only its endpoint uses `"transport": "unix"`.

```json
{
  "defaultTarget": "first",
  "targets": [
    {
      "handle": "first",
      "alias": "Atlas",
      "hostId": "host-1",
      "capacityFile": "/private/ranger/first.json",
      "endpoint": {
        "target": "worker-pilot",
        "remoteCli": "/opt/ranger/bin/ranger",
        "remoteConfig": "/private/ranger/receiver.json",
        "executorId": "pilot-1",
        "repository": "github:github.com/example/project",
        "timeoutSeconds": 3600
      }
    },
    {
      "handle": "second",
      "alias": "Birch",
      "hostId": "host-2",
      "capacityFile": "/private/ranger/second.json",
      "endpoint": {
        "transport": "unix",
        "socketPath": "/private/ranger-ipc/worker.sock",
        "connector": "/private/ranger/connectors/worker-socket",
        "connectorSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        "receiverUid": 1402,
        "executorId": "pilot-2",
        "repository": "github:github.com/example/project",
        "timeoutSeconds": 3600
      }
    }
  ]
}
```

### Build and trust boundary

Build offline with pinned Bun 1.3.14 from the reviewed revision. These commands produce local binaries only.

```sh
cc -O2 -std=c11 -Wall -Wextra -Werror ops/worker-socket.c -o worker-socket
bun build --compile --minify --no-compile-autoload-dotenv --no-compile-autoload-bunfig \
  src/remote-test/worker-local.ts --outfile ranger-worker-local
```

On macOS, sign the reviewed binaries and verify their signatures. For offline checks an ad hoc signature suffices. Record the final signed SHA-256 digests and verify them again before use. Keep the [virtualization entitlement](remote-test-worker-apple.md) on the Apple helper alone.

The following argument shapes describe the operator boundary. Obtain operator authorization for installation, startup and installed checks under [#674](https://github.com/the-metafactory/ranger/issues/674).

```text
worker-socket listen ABS_SOCKET COORDINATOR_UID ABS_RECEIVER ABS_CONFIG
worker-socket connect ABS_SOCKET RECEIVER_UID
```

The isolated receiver account owns the listener. Fix the coordinator UID, signed receiver executable and [worker-only receiver configuration](remote-test-worker-apple.md#choose-the-host-topology) in its launch policy. Set `apple.workerOnly` to `true` and `apple.transport` to `"unix"` in that receiver file. Match the endpoint’s executor ID and repository. The listener invokes that binary with exactly `--local-stdio --config ABS_CONFIG` and no SSH environment. Keep the private configuration outside the socket directory. Ranger invokes the configured connector automatically for submission and lookup. Both ends check the operating system's peer UID. Only trusted coordinator processes may run under the coordinator UID. Use distinct unprivileged accounts with positive numeric UIDs.

Use canonical absolute paths outside checkouts. Deploy separate copies of the native binary for the two accounts only after authorization.

- The coordinator owns the connector with mode `0500` in its own `0700` directory. Use root-owned or coordinator-owned ancestors protected from replacement. Set `connectorSha256` to the final signed connector's SHA-256 digest in 64 lowercase hex characters.
- Keep the listener and local receiver under receiver or root ownership, protected from replacement. Use mode `0500` for receiver-owned binaries. Keep the configuration single-linked with mode `0600` inside its own receiver-owned `0700` directory. Use root-owned or receiver-owned ancestors without group or world write access.
- Limit `socketPath` to 103 UTF-8 bytes. The socket has mode `0666` inside a dedicated receiver-owned `0711` directory so the coordinator can traverse the directory and connect. The listener authenticates the peer before reading its request. An existing socket blocks startup. Reconcile the previous listener, its children and outstanding work before considering cleanup.

### Verify local ingress

Run `bun test --timeout=60000 test/worker-only.test.ts test/worker-socket.test.ts` offline. The socket tests compile a same-account fixture with `RANGER_SOCKET_TEST_SAME_UID` for positive exchanges. Never deploy that build. The production helper rejects a peer running under its own UID. They cannot certify an installed listener, a host-wide absence of test routes or production account separation.

For separately authorized installed checks, keep real submissions disabled. Use only synthetic data. Record signed digests, the reviewed revision and the independent review outcome privately.

1. Have an independent reviewer verify both accounts, effective listener arguments, executable ownership, configuration, directory permissions and peer identities. Confirm that the worker account has no SSH entry. Audit services, bus consumers, scheduled jobs, local launchers and alternate accounts for other test or worker admission paths. Require one receiver, one ledger and one physical slot. Stop on any coverage gap.
2. Verify refusal for an unexpected UID on either end, a changed connector digest and test payloads. Confirm the standard CLI rejects the worker-only file. Check the intended coordinator can retrieve a recorded synthetic outcome with no new launch. Verify a lost reply stays bound to the original endpoint.
3. Complete the [physical slot and cleanup checks](remote-test-worker-apple.md#verification-and-rollback). For rollback, stop new submissions and reconcile outstanding lookups before stopping the listener or changing the endpoint. Preserve both ledgers and any unresolved reservations. Lookup binds the socket path, receiver UID, connector path and signed connector digest. Drain before rotating any of these values. Never switch a pending attempt to SSH.

## Worker-only Apple entry point

For a worker-only host reached over SSH, use the [worker-only receiver configuration](remote-test-worker-apple.md#choose-the-host-topology). The standard CLI rejects that configuration. Shared test hosts keep the standard receiver and `testConfigFile`.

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
4. Inspect startup, clone, bridge and probe readiness, worker and return-bundle creation times in milliseconds. This path has no separate dependency install. `dependencyMs` is null, as is `returnMs` when no bundle was built. Missing measurements remain unknown. Time transport and end-to-end latency separately.

For a blocked implementation, the worker leaves HEAD unchanged and writes an uncommitted report. Ranger validates the reason and resume condition and routes the private receipt through the usual prerequisite or ruling workflow. A report cannot request an upstream release. Status output includes `"blocked": true` and omits the report. Treat a stopped SSH client or socket connector as an uncertain outcome.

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

For rollback, pause new work, reconcile outstanding passes, restore the previously approved map configuration, then reload Ranger’s configuration. Removing the block enables local execution. Keep excluded machines ineligible. Retain the private evidence for review.

When workers and tests share a machine, follow [shared capacity setup and recovery](remote-test-executor.md#one-slot-for-tests-and-workers) before enabling either executor.
