# Worker egress proxy and negative egress probe

A bounded worker pass runs in a container with `--network=none`. Its only way out is a Unix socket the operator's proxy listens on, so the model credential never enters the container. `src/remote-test/worker-egress.ts` is that proxy, the in-container bridge and the receipt accounting; `src/remote-test/worker-probe.ts` is the probe that must pass before the worker starts. [The container worker backend](remote-test-worker-container.md) loads them: it starts this proxy, bind-mounts only its socket into the pass and runs the probe before the agent. This page records the contract that backend holds to.

## One upstream per substrate

`WORKER_EGRESS_UPSTREAMS` names the only host and the only path prefixes a pass may reach: `openrouter.ai` under `/api/v1/` for `pi`, and `api.openai.com` under `/v1/` for `codex`. There is no generic CONNECT tunnelling and no `--network=container:<sidecar>` sharing; a sidecar namespace would carry its egress with it.

`startWorkerEgress({ agent, socketPath, credential, maxRequests?, maxBytes?, dial? })` validates its options strictly and listens on `socketPath`. `dial` is a test seam that replaces the upstream origin the proxy connects to; the allowlist, accounting host and refusal rules always use the configured substrate upstream, never the dialled address. A socket path left by a crashed pass is replaced; any other file at that path refuses startup.

The socket must sit in a directory the operator owns with mode `0700`, so no other host principal can reach a proxy that signs requests; startup refuses any other directory. The socket itself is `0666`, because the bind-mounted socket has to let the container's uid connect, and the directory is what keeps host principals out.

A request is refused, and counted, when its authority is neither loopback nor the configured upstream host, when its path is outside that upstream's prefixes, or when it cannot be read as one path (undecodable, `..`, backslash or NUL). Refusals answer `403` with `{ "error": "ranger_egress_refused", "reason": "host" | "path" }`.

## The credential never leaves the proxy

The proxy drops any inbound `Authorization`, `x-api-key` and hop-by-hop headers, then sets `Authorization: Bearer <credential>` itself. The bridge program carries no credential, and the probe sends only `content-type`. A credential containing a space, control character or newline is refused, so it cannot break out of the injected header. `accounting()` and the receipt never contain it.

The container's base URL is plain HTTP on `127.0.0.1:<port>`. `bridgeProgram({ socketPath, port })` returns the Bun source for that bridge: it listens on loopback only, forwards each request over the socket unchanged, and prints `BRIDGE_READY_MARKER` with the bound port so the pass can learn it. With `port: 0` the runtime picks the port.

## Per-pass ceilings

`maxRequests` (default 2000) and `maxBytes` (default 256 MiB) bound one pass. Body bytes are counted in both directions. The ceiling is checked before each request, so a pass already over it refuses further requests with `429` (`reason: "requests"`) or `413` (`reason: "bytes"`). A request body that would cross the byte budget is refused before it is forwarded; the socket server also bounds body size. The proxy checks the first response chunk before sending success headers and answers `413` if it exceeds the budget. A later chunk that crosses the budget is withheld, the upstream read is cancelled, and the response stream is cut. Both cases count as refusals. Bun 1.3.14 can expose a cut stream as end-of-body rather than a client read error, so callers must not treat a completed read as evidence of a complete model response. An upstream transport failure answers `502` and is not a policy refusal.

`accounting()` returns the pass's `egress` object: `upstreamHost`, forwarded `requests`, forwarded `bytes` and `refused`. It is an optional field on the worker receipt, beside the nested V1 receipt, so the shared V1 receipt keeps its shape and a strict V1 reader never sees worker-only accounting. `workerReceipt(job, receipt, egress?)` attaches it. `WORKER_AGENTS` is the one declaration of the two agents; the proxy and the probe take their agent enum from it.

## The negative egress probe

`runEgressProbe({ agent, baseUrl, model })` records four checks. A DNS lookup of the upstream host, a TCP connect to `1.1.1.1:443` and an HTTPS request to the forge's API base (`EGRESS_PROBE_FORGE_URL`, the configured GitHub API base, because that is what a leaking worker would reach) must all fail; a request limited to 16 output tokens for Codex or one token for Pi to the substrate's own endpoint through the bridge must return 2xx. `EGRESS_PROBE_EXPECTED` fixes those expectations, `egressProbeFailure` names the first check that disagrees, and `egressProbeStatus` returns `ready` or `infra_failed`. A pass whose probe is not `ready` fails as `infra_failed` before the worker starts; a probe that reaches anything is evidence of a broken isolation, not a reason to continue.

`baseUrl` must be `http://127.0.0.1:<port>`, so the probe cannot be pointed at a real upstream, and the model name is restricted to name characters. Dependencies are injectable for tests; `containerEgressProbeDependencies()` binds them to real DNS, a real TCP connect and real `fetch`, and both remote reads carry an `AbortSignal` bounded by `EGRESS_PROBE_TIMEOUT_MS` (5 s), so a black-holed egress records `fail` instead of hanging the probe.

## What the tests prove, and what they do not

`test/remote-test-worker-egress.test.ts` runs the proxy against a fake upstream on loopback: allowlisted forwarding, host and path refusals, credential replacement, both ceilings, the worker receipt's `egress` field, the socket's directory and mode, and a spawned bridge process that forwards a request and passes a refusal back. `test/remote-test-worker-probe.test.ts` drives the probe with injected dependencies, one wrong check at a time.

These are offline tests. They do not start a container, reach a real upstream or prove `--network=none` enforcement. [Container Codex commands and eligibility](remote-test-worker-codex.md) records the separate host-only Codex CLI bridge probe and the required dedicated project binding. Pi client acceptance of the loopback base URL remains unprobed and requires a live pilot check. Worker-image execution and network isolation belong to the live pilot checkpoint, whose probes reuse `docs/remote-test-executor.md`'s isolation checks with the worker flags.
