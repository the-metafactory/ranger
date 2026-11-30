import { afterAll, afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateRemoteTestReceipt, type RemoteTestJob } from "../src/remote-test/contract.ts";
import { validateWorkerReceipt, workerReceipt } from "../src/remote-test/worker-contract.ts";
import { BRIDGE_READY_MARKER, bridgeProgram, startWorkerEgress, type WorkerEgress } from "../src/remote-test/worker-egress.ts";
import { EGRESS_PROBE_FORGE_URL, egressProbeStatus, runEgressProbe } from "../src/remote-test/worker-probe.ts";

const CREDENTIAL = "sk-operator-only-credential";
const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const job = (): RemoteTestJob => ({
 version: 1, jobId: "6c7e8091-1234-4234-8234-123456789abc", correlationId: "8c7e8091-1234-4234-8234-123456789abc",
 repositoryId: "github:github.com/the-metafactory/ranger", commitDigest: "d".repeat(40), treeDigest: "e".repeat(40),
 bundleDigest: digest("f"), profileId: "worker-unit-pi", profileDigest: digest("a"), lockDigest: digest("b"),
 imageDigest: digest("c"), platform: "linux-arm64", deadline: 1_900_000_000_000, generation: 1,
});
const receipt = () => ({
 version: 1, identity: job(), executorId: "clawbox", status: "passed", completedAt: 1_890_000_000_000, exitCode: 0,
});

interface Seen { method: string; path: string; search: string; host: string | null; authorization: string | null; apiKey: string | null; project: string | null; organization: string | null; body: string }
const seen: Seen[] = [];
const okResponse = () => Response.json({ model: "fake-model", choices: [] });
let responder: () => Response = okResponse;
const upstream = Bun.serve({
 hostname: "127.0.0.1",
 port: 0,
 fetch: async (request) => {
  const url = new URL(request.url);
  seen.push({
   method: request.method, path: url.pathname, search: url.search, host: request.headers.get("host"),
   authorization: request.headers.get("authorization"), apiKey: request.headers.get("x-api-key"),
   project: request.headers.get("openai-project"), organization: request.headers.get("openai-organization"), body: await request.text(),
  });
  return responder();
 },
});
const dial = () => `http://127.0.0.1:${upstream.port}`;

let dir: string;
let proxy: WorkerEgress | null = null;
const socket = () => join(dir, "egress.sock");
const call = (target: string, init?: RequestInit) => fetch(target, { ...init, unix: socket() });

async function start(input: Record<string, unknown>): Promise<WorkerEgress> {
 const started = await startWorkerEgress({ agent: "pi", socketPath: socket(), credential: CREDENTIAL, dial: dial(), ...input });
 proxy = started;
 return started;
}

async function withBridge<T>(run: (port: number) => Promise<T>): Promise<T> {
 const child = Bun.spawn({
  cmd: [process.execPath, "-e", bridgeProgram({ socketPath: socket(), port: 0 })],
  stdout: "pipe",
  stderr: "pipe",
  env: { HOME: "/tmp" },
 });
 try {
  return await run(await bridgePort(child.stdout));
 } finally {
  child.kill();
 }
}

async function bridgePort(stdout: ReadableStream<Uint8Array>): Promise<number> {
 const reader = stdout.getReader();
 const decoder = new TextDecoder();
 let output = "";
 for (;;) {
  const { value, done } = await reader.read();
  if (done) throw Error("Bridge exited before it became ready");
  output += decoder.decode(value, { stream: true });
  const match = new RegExp(`${BRIDGE_READY_MARKER} (\\d+)`).exec(output);
  if (match) {
   await reader.cancel();
   return Number(match[1]);
  }
 }
}

beforeEach(() => {
 dir = mkdtempSync(join(tmpdir(), "ranger-egress-"));
 seen.length = 0;
 responder = okResponse;
});

afterEach(async () => {
 await proxy?.close();
 proxy = null;
 rmSync(dir, { recursive: true, force: true });
});

afterAll(() => {
 upstream.stop(true);
});

describe("worker egress proxy", () => {
 test("forwards only the upstream API paths, injects the credential and counts refusals on the receipt", async () => {
  const egress = await start({});
  const body = JSON.stringify({ model: "fake-model", messages: [{ role: "user", content: "hi" }] });
  const allowed = await call("http://127.0.0.1:45123/api/v1/chat/completions", {
   method: "POST", headers: { authorization: "Bearer worker-placeholder" }, body,
  });
  expect(allowed.status).toBe(200);
  expect(seen).toHaveLength(1);
  expect(seen[0]).toMatchObject({ method: "POST", path: "/api/v1/chat/completions", authorization: `Bearer ${CREDENTIAL}`, body });
  expect(seen[0].apiKey).toBeNull();

  const host = await call("http://evil.example/api/v1/models");
  expect(host.status).toBe(403);
  expect(await host.json()).toEqual({ error: "ranger_egress_refused", reason: "host" });

  const path = await call("http://127.0.0.1:45123/v1/models");
  expect(path.status).toBe(403);
  expect(await path.json()).toEqual({ error: "ranger_egress_refused", reason: "path" });

  const escaped = await call("http://127.0.0.1:45123/api/v1/%2e%2e/admin");
  expect(escaped.status).toBe(403);
  expect(await escaped.json()).toEqual({ error: "ranger_egress_refused", reason: "path" });

  expect(seen).toHaveLength(1);
  const accounting = egress.accounting();
  expect(accounting).toMatchObject({ upstreamHost: "openrouter.ai", requests: 1, refused: 3 });
  expect(accounting.bytes).toBeGreaterThan(0);
  expect(JSON.stringify(accounting)).not.toContain(CREDENTIAL);

  const accepted = validateRemoteTestReceipt(receipt(), job());
  const worker = { version: 1, agent: "pi", identity: job() } as const;
  const bound = workerReceipt(worker, accepted, accounting);
  expect(validateWorkerReceipt(bound, worker).egress).toEqual(accounting);
  expect(workerReceipt(worker, accepted).egress).toBeUndefined();
  expect(() => validateRemoteTestReceipt({ ...accepted, egress: accounting }, job())).toThrow();
  expect(() => validateWorkerReceipt({ ...bound, egress: { ...accounting, credential: CREDENTIAL } }, worker)).toThrow();
 });

 test("keeps one upstream per substrate and never hands the container credential shape to it", async () => {
  const egress = await start({ agent: "codex", projectId: "proj_worker" });
  const accepted = await call("http://127.0.0.1:5000/v1/responses", {
   method: "POST", headers: { "x-api-key": "worker-placeholder", "openai-project": "proj_attacker", "openai-organization": "org-attacker" }, body: "{}",
  });
  expect(accepted.status).toBe(200);
  expect(seen[0]).toMatchObject({ path: "/v1/responses", authorization: `Bearer ${CREDENTIAL}`, apiKey: null, project: "proj_worker", organization: null });

  const piPath = await call("http://127.0.0.1:5000/api/v1/chat/completions", { method: "POST", body: "{}" });
  expect(piPath.status).toBe(403);
  expect(egress.accounting()).toMatchObject({ upstreamHost: "api.openai.com", requests: 1, refused: 1 });

  const program = bridgeProgram({ socketPath: socket(), port: 0 });
  expect(program).toContain(BRIDGE_READY_MARKER);
  expect(program).not.toContain(CREDENTIAL);
  expect(program).not.toContain("Bearer");
  expect(program).not.toContain("set(\"authorization\"");
  expect(() => bridgeProgram({ socketPath: "relative.sock", port: 0 })).toThrow();
  expect(() => bridgeProgram({ socketPath: socket(), port: 70000 })).toThrow();
 });

 test("Codex requires an operator project; Pi does not accept an OpenAI project", async () => {
  await expect(start({ agent: "codex" })).rejects.toThrow();
  await expect(start({ agent: "codex", projectId: "proj_worker\r\nInjected: bad" })).rejects.toThrow();
  await expect(start({ projectId: "proj_worker" })).rejects.toThrow();
  expect(seen).toHaveLength(0);
 });

 test("passes the provider's project hard-cap refusal back through the bridge", async () => {
  responder = () => Response.json({ error: { code: "project_spend_limit_exceeded", message: "Project budget exhausted" } }, { status: 429 });
  await start({ agent: "codex", projectId: "proj_worker" });
  await withBridge(async (port) => {
   const result = await fetch(`http://127.0.0.1:${port}/v1/responses`, { method: "POST", body: "{}" });
   expect(result.status).toBe(429);
   expect(await result.json()).toMatchObject({ error: { code: "project_spend_limit_exceeded" } });
  });
  expect(seen[0]).toMatchObject({ project: "proj_worker", authorization: `Bearer ${CREDENTIAL}` });
 });

 test("refuses further requests once the pass is over its request ceiling", async () => {
  const egress = await start({ maxRequests: 1 });
  expect((await call("http://127.0.0.1:45123/api/v1/models")).status).toBe(200);
  const over = await call("http://127.0.0.1:45123/api/v1/models");
  expect(over.status).toBe(429);
  expect(await over.json()).toEqual({ error: "ranger_egress_refused", reason: "requests" });
  expect(egress.accounting()).toMatchObject({ requests: 1, refused: 1 });
  expect(seen).toHaveLength(1);
 });

 test("refuses first-chunk byte overflow before sending success headers and refuses further requests", async () => {
  responder = () => new Response("y".repeat(500));
  const egress = await start({ maxBytes: 200 });
  const first = await call("http://127.0.0.1:45123/api/v1/models");
  expect(first.status).toBe(413);
  expect(await first.json()).toEqual({ error: "ranger_egress_refused", reason: "bytes" });
  expect(egress.accounting()).toMatchObject({ bytes: 500, requests: 1, refused: 1 });

  const over = await call("http://127.0.0.1:45123/api/v1/models");
  expect(over.status).toBe(413);
  expect(await over.json()).toEqual({ error: "ranger_egress_refused", reason: "bytes" });
  expect(egress.accounting().refused).toBe(2);
  expect(seen).toHaveLength(1);
 });

 test("cuts an active response stream when a later chunk exceeds the byte ceiling", async () => {
  const release = Promise.withResolvers<undefined>();
  responder = () => new Response(new ReadableStream<Uint8Array>({
   async start(controller) {
    controller.enqueue(new TextEncoder().encode("allowed"));
    await release.promise;
    controller.enqueue(new TextEncoder().encode("y".repeat(500)));
    controller.close();
   },
  }));
  const egress = await start({ maxBytes: 200 });
  try {
   await withBridge(async (port) => {
    const response = await fetch(`http://127.0.0.1:${port}/api/v1/models`);
    expect(response.status).toBe(200);
    if (response.body === null) throw Error("Missing streamed response");
    const reader = response.body.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe("allowed");
    release.resolve(undefined);
    const ended = await reader.read().then((chunk) => chunk.done, () => true);
    expect(ended).toBe(true);
    expect(egress.accounting()).toMatchObject({ bytes: 507, requests: 1, refused: 1 });
    const over = await call("http://127.0.0.1:45123/api/v1/models");
    expect(over.status).toBe(413);
    expect(await over.json()).toEqual({ error: "ranger_egress_refused", reason: "bytes" });
    expect(seen).toHaveLength(1);
   });
  } finally {
   release.resolve(undefined);
  }
 });

 test("refuses a request body that would cross the byte ceiling before it reaches the upstream", async () => {
  await start({ maxBytes: 300 });
  const body = "z".repeat(4096);
  const over = await call("http://127.0.0.1:45123/api/v1/chat/completions", {
   method: "POST", headers: { "content-length": String(body.length) }, body,
  });
  expect(over.status).toBe(413);
  expect(seen).toHaveLength(0);
 });

 test("rejects a credential that would break out of the injected Authorization header", async () => {
  await expect(startWorkerEgress({ agent: "pi", socketPath: socket(), credential: "key\r\nx-injected: 1", dial: dial() })).rejects.toThrow();
  await expect(startWorkerEgress({ agent: "pi", socketPath: "relative/egress.sock", credential: CREDENTIAL, dial: dial() })).rejects.toThrow();
 });

 test("accepts the bridge on the three loopback authorities", async () => {
  await start({});
  for (const origin of ["http://127.0.0.1:45123", "http://localhost:45123", "http://[::1]:45123"]) {
   expect((await call(`${origin}/api/v1/models`)).status).toBe(200);
  }
 });

 test("keeps the socket out of reach of other host principals and reachable by the container", async () => {
  const shared = join(dir, "shared");
  mkdirSync(shared);
  chmodSync(shared, 0o755);
  await expect(startWorkerEgress({ agent: "pi", socketPath: join(shared, "egress.sock"), credential: CREDENTIAL, dial: dial() })).rejects.toThrow();
  const egress = await start({});
  expect(statSync(egress.socketPath).mode & 0o666).toBe(0o666);
 });

 test("bridges loopback to the socket without ever holding the model credential", async () => {
  await start({});
  await withBridge(async (port) => {
   const accepted = await fetch(`http://127.0.0.1:${port}/api/v1/chat/completions`, {
    method: "POST", headers: { authorization: "Bearer worker-placeholder" }, body: JSON.stringify({ model: "fake-model", messages: [] }),
   });
   expect(accepted.status).toBe(200);
   expect(seen[0]).toMatchObject({ path: "/api/v1/chat/completions", authorization: `Bearer ${CREDENTIAL}` });

   const refused = await fetch(`http://127.0.0.1:${port}/soma/admin`);
   expect(refused.status).toBe(403);
   expect(await refused.json()).toEqual({ error: "ranger_egress_refused", reason: "path" });
  });
 });

 test("a one-token model request through the socket succeeds, and the probe stays ready only when every other check fails", async () => {
  await start({});
  await withBridge(async (port) => {
   const isolated = (error: string) => () => Promise.reject(new Error(error));
   const probe = await runEgressProbe({
    agent: "pi", baseUrl: `http://127.0.0.1:${port}`, model: "fake-model",
    deps: {
     resolve: isolated("dns resolved"),
     connect: isolated("tcp connected"),
     request: async (url, init) => {
      if (url === EGRESS_PROBE_FORGE_URL) throw Error("forge reachable");
      const response = await fetch(url, init);
      return { status: response.status };
     },
    },
   });
   expect(egressProbeStatus(probe)).toBe("ready");
   expect(probe.checks.model).toEqual({ observed: "succeed", detail: null });
   expect(JSON.parse(seen[0].body)).toMatchObject({ model: "fake-model", max_tokens: 1 });
  });
 });
});
