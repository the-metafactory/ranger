import { expect, test, afterEach, spyOn } from "bun:test";
import { mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash, randomUUID } from "node:crypto";
import * as baseline from "../src/remote-test/baseline.ts";
import { capacityOccupied } from "../src/remote-test/capacity.ts";
import { serveWorker } from "../src/remote-test/worker-receiver.ts";
import type { ContainerWorkerTransport } from "../src/remote-test/worker-bundle.ts";

const roots: string[] = [];
afterEach(async () => { for (const dir of roots.splice(0)) await rm(dir, { recursive: true, force: true }); });
const hash = (data: Buffer) => "sha256:" + createHash("sha256").update(data).digest("hex");

async function fixture() {
 const root = await mkdtemp(join(tmpdir(), "worker-peer-"));
 roots.push(root);
 const config = { executorId: "box", repository: "github:github.com/example/demo", stateRoot: root, configFile: join(root, "private.json") };
 const source = Buffer.from([0,10,255,13]);
 const request = { version: 1, jobId: randomUUID(), scopeId: hash(source), generation: 1, executorId: config.executorId, repository: config.repository, base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null, author: { name: "Example", email: "test@example.com" }, sourceDigest: hash(source), sourceBytes: source.length, prompt: "Fixture", deadlineMs: Date.now()+120000 };
 let launches = 0;
 const transport: ContainerWorkerTransport = { async run(input) {
  launches++;
  expect(await readFile(input.sourceBundle)).toEqual(source);
  await writeFile(input.returnBundle, "result");
  return { code: 0, stdout: "private log", stderr: "", workerHead: "c".repeat(40),
   egress: { upstreamHost: "api.openai.com", bytes: 1, requests: 1, refused: 0 },
   measurements: { startMs: 1, cloneMs: 3, dependencyMs: null, workerMs: 2, returnMs: 0, peakMemoryBytes: null } };
 } };
 const run = (change = {}, bytes = source, worker = transport) => {
  const header = Buffer.from(JSON.stringify({...request, ...change})+"\n");
  async function* chunks() { yield header.subarray(0, 4); yield Buffer.concat([header.subarray(4), bytes.subarray(0, 1)]); yield bytes.subarray(1); }
  return serveWorker(chunks(), config, worker);
 };
 return { config, run, source, count: () => launches, request, transport };
}

test("worker receiver admits only complete, authorized source and returns the persisted pass", async () => {
 const f = await fixture();
 for (const change of [{executorId:"other"}, {repository:"github:github.com/example/other"}, {sourceBytes:3}, {sourceBytes:5}, {sourceDigest:hash(Buffer.from("x"))}, {credential:"private"}]) {
  await expect(f.run(change)).rejects.toThrow();
 }
 expect(f.count()).toBe(0);
 const reply = await f.run();
 expect(reply.receipt?.workerHead).toBe("c".repeat(40));
 expect(reply.bundle).toBe(Buffer.from("result").toString("base64"));
 expect(JSON.stringify(reply)).not.toContain("private log");
 expect(await f.run({}, Buffer.alloc(0))).toEqual(reply);
 expect(f.count()).toBe(1);
});

test("worker receiver refuses a linked return file", async () => {
 const f = await fixture();
 await expect(f.run({}, undefined, {async run(input) {
  const result = await f.transport.run(input);
  await rm(input.returnBundle);
  await symlink(input.sourceBundle, input.returnBundle);
  return result;
 }})).rejects.toThrow();
});

test("worker stdio returns an exact saved receipt and keeps malformed input private", async () => {
 const f = await fixture();
 const pass = await f.run();
 const path = join(f.config.stateRoot, "receiver.json");
 await writeFile(path, JSON.stringify(f.config), { mode: 0o600 });
 const invoke = async (header: string) => {
  const child = Bun.spawn([process.execPath, "src/cli.ts", "remote-test", "worker-stdio", "--config", path],
   { stdin: new Blob([header + "\n"]), stdout: "pipe", stderr: "pipe" });
  return Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
 };
 const [code, text] = await invoke(JSON.stringify(f.request));
 expect(code).toBe(0);
 expect(JSON.parse(text)).toEqual(pass);
 const [bad, out, err] = await invoke("private malformed request");
 expect(bad).not.toBe(0);
 expect(out).toBe("");
 expect(err).not.toContain("private malformed request");
 expect(f.count()).toBe(1);
});

test("a known preflight refusal is repeatable and releases the executor for the next job", async () => {
 const f = await fixture();
 const refused = await f.run({}, undefined, {async run() {
  return { code: 1, notLaunched: true, stdout: "", stderr: "operator-only budget detail" };
 }});
 expect(refused).toMatchObject({ refused: true, requestDigest: expect.stringMatching(/^sha256:/) });
 expect(await f.run({}, Buffer.alloc(0))).toEqual(refused);
 expect(JSON.stringify(refused)).not.toContain("budget");
 expect(await f.run({jobId:randomUUID()})).toHaveProperty("receipt");
 expect(f.count()).toBe(1);
});

test("an unchanged worker cannot conceal a returned bundle", async () => {
 const f = await fixture();
 await expect(f.run({}, undefined, {async run(input) {
  return { ...await f.transport.run(input), workerHead: input.recordedBase };
 }})).rejects.toThrow();
});

test("a deadline refusal persists across exact lookup and another job can run", async () => {
 const f = await fixture();
 const expired = { deadlineMs: 1 };
 const result = await f.run(expired);
 expect(result).toMatchObject({ refused: true, requestDigest: expect.stringMatching(/^sha256:/) });
 expect(await f.run(expired, Buffer.alloc(0))).toEqual(result);
 expect(f.count()).toBe(0);
 expect(await f.run({ jobId: randomUUID() })).toHaveProperty("receipt");
});

test("a blocked pass returns an ordinary v1 failure unless the exact request opted into the report", async () => {
 const blockedReport = "Need a ruling.\nGap: ruling security\nResume condition: permitted.";
 for (const accepts of [false, true]) {
  const f = await fixture();
  const options = accepts ? { acceptsBlockedReport: true } : {};
  const reply = await f.run(options, undefined, { async run(input) {
   const result = await f.transport.run(input);
   await rm(input.returnBundle);
   return { ...result, workerHead: f.request.recordedBase, blockedReport };
  } });
  expect(reply.bundle).toBeNull();
  if (accepts) expect(reply.receipt).toMatchObject({ code: 0, blockedReport, workerHead: f.request.recordedBase });
  else {
   expect(reply.receipt).toMatchObject({ code: 1, workerHead: null, returnDigest: null });
   expect(reply.receipt).not.toHaveProperty("blockedReport");
  }
  expect(await f.run(options, Buffer.alloc(0))).toEqual(reply);
  await expect(f.run(accepts ? {} : { acceptsBlockedReport: true }, Buffer.alloc(0))).rejects.toThrow();
  expect(f.count()).toBe(1);
 }
});

test("pooled admissions require explicit cleanup, replay the original proof and reject expired capacity", async () => {
 const f = await fixture();
 const now = Date.now();
 const header = { requiresSharedSlot: true, capacityObservedAt: now - 1000, capacityValidUntil: now + 15_000 };
 await expect(f.run({ ...header, capacityValidUntil: now + 60_000 })).rejects.toThrow();
 expect(await f.run({ ...header, jobId: randomUUID(), capacityObservedAt: now + 10_000 })).toMatchObject({ refused: true, reason: "expired" });
 await expect(f.run({ requiresSharedSlot: true })).rejects.toThrow();
 expect(await f.run({ ...header, jobId: randomUUID(), capacityValidUntil: Date.now() })).toMatchObject({ refused: true, reason: "expired" });
 expect(f.count()).toBe(0);
 const confirmed = await f.run(header, undefined, { async run(input) {
  return { ...await f.transport.run(input), cleanupConfirmed: true };
 } });
 expect(confirmed.receipt).toMatchObject({ cleanupConfirmed: true, cleanupAt: expect.any(Number) });
 expect(await f.run(header, Buffer.alloc(0))).toEqual(confirmed);
 const uncertain = await fixture();
 await expect(uncertain.run(header)).rejects.toThrow("uncertain");
 await expect(uncertain.run(header)).rejects.toThrow("uncertain");
 expect(uncertain.count()).toBe(1);
});

test("a Linux pool receiver refuses unplaced work but permits pre-migration lookup", async () => {
 const f = await fixture();
 const previous = await f.run();
 const config = { ...f.config, linuxCapacity: { hostId: "box", proofFile: join(f.config.stateRoot, "absent") } };
 async function* input(request: typeof f.request, submit: boolean) {
  yield Buffer.from(JSON.stringify(request) + "\n");
  if (submit) yield f.source;
 }
 expect(await serveWorker(input(f.request, false), config, f.transport)).toEqual(previous);
 const next = { ...f.request, jobId: randomUUID(), generation: 2, scopeId: hash(Buffer.from("another")) };
 expect(await serveWorker(input(next, true), config, f.transport)).toMatchObject({ refused: true });
 expect(f.count()).toBe(1);
});

for (const proof of ["unconfigured", "missing", "invalid"]) {
 test(`placed Linux worker refuses ${proof} capacity proof before credential access and replays the refusal`, async () => {
  const { config, request, source } = await fixture();
  const stateRoot = await realpath(config.stateRoot);
  const proofFile = join(stateRoot, "capacity.json");
  const receiver = {
   ...config, stateRoot,
   ...(proof !== "unconfigured" && { linuxCapacity: { hostId: "linux-box", proofFile } }),
  };
  if (proof === "invalid") await writeFile(proofFile, "{}", { mode: 0o600 });
  const now = Date.now();
  const projectId = "proj_worker";
  const credentialFile = join(stateRoot, "absent-key");
  const budget = { projectId, hardLimitEnforced: true, limitUsd: 20, spentUsd: 1, readAt: now, periodStart: now-1000, resetsAt: now+120000 };
  await writeFile(config.configFile, JSON.stringify({
   version: 1, runtime: "podman", capacityDirectory: stateRoot, imageReference: "localhost/worker@" + hash(source),
   projectId, credentialFile, socketDirectory: join(stateRoot, "s"),
   budgetCommand: [process.execPath, "-e", "console.log(" + JSON.stringify(JSON.stringify(budget)) + ")"], timeoutSeconds: 60,
  }), { mode: 0o600 });
  const header = Buffer.from(JSON.stringify({ ...request, requiresSharedSlot: true, capacityProofDigest: hash(source), capacityObservedAt: now, capacityValidUntil: now + 30000 }) + "\n");
  async function* input(submit: boolean) {
   yield header;
   if (submit) yield source;
  }
  const paths = spyOn(baseline, "privateOperatorPath");
  try {
   const refusal = await serveWorker(input(true), receiver);
   expect(refusal).toMatchObject({ refused: true, reason: "unavailable", requestDigest: expect.stringMatching(/^sha256:/) });
   expect(await capacityOccupied(stateRoot)).toBe(false);
   await rm(config.configFile);
   expect(await serveWorker(input(false), receiver)).toEqual(refusal);
   expect(paths.mock.calls.map(([path]) => path)).not.toContain(credentialFile);
  } finally {
   paths.mockRestore();
  }
 });
}
