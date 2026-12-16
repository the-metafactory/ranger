import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { createHash } from "node:crypto";
import { withWorkerSocket } from "./worker-socket-fixture.ts";
import { workerPool } from "./worker-pool.ts";
import { observedEvidence } from "./placement-evidence.ts";
import { afterEach, expect, spyOn, test } from "bun:test";
import { chmod, link, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lookupPlacement } from "../src/remote-test/placement.ts";
import { readBundleSnapshot, type SshRunner } from "../src/remote-test/ssh-client.ts";
import { SSH_LIMITS } from "../src/remote-test/ssh-protocol.ts";
import { workerBundleDigest, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import { WorkerRequestSchema, type WorkerRequest } from "../src/remote-test/worker-request.ts";
import { configuredWorkerTransport, createSshWorkerTransport, lookupSshWorkerPass, readWorkerSshTarget, WorkerSubmissionPending, WorkerSubmissionRefused } from "../src/remote-test/worker-ssh.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const target = {
 repository: "github:github.com/example/project", executorId: "fixture", timeoutSeconds: 600,
 target: "worker@box", remoteCli: "/opt/ranger", remoteConfig: "/private/path with spaces",
};
const source = Buffer.from([0, 255, 10, 32]);
const returned = Buffer.from([20, 251, 252, 10]);
function response(request: WorkerRequest) {
 const { jobId, generation, executorId, sourceDigest } = request;
 return {
  receipt: {
   version: 1 as const, jobId, generation, executorId, sourceDigest, requestDigest: workerRequestDigest(request),
   returnDigest: workerBundleDigest(returned), workerHead: "d".repeat(40), code: 0,
   egress: { upstreamHost: "api.openai.com", requests: 1, bytes: 42, refused: 0 },
   measurements: { startMs: 1, cloneMs: 2, dependencyMs: 3, workerMs: 4, returnMs: 5, peakMemoryBytes: 6 },
  },
  bundle: returned.toString("base64"),
 };
}
async function fixture() {
 const stateRoot = await realpath(await mkdtemp(join(tmpdir(), "ranger-worker-ssh-")));
 roots.push(stateRoot);
 const context = { repository: target.repository, generation: 3, scopeId: "sha256:" + "a".repeat(64), stateRoot };
 const input = {
  prompt: "do work\nsecond line", base: "main", recordedBase: "c".repeat(40), fetchedBaseTip: null,
  author: { name: "Bot", email: "bot@example.org" }, opts: { timeoutMs: 120_000, env: { GH_TOKEN: "local-credential" } },
  sourceBundle: join(stateRoot, "source.bundle"), returnBundle: join(stateRoot, "out.bundle"),
 };
 await writeFile(input.sourceBundle, source);
 return { context, input };
}
async function decode(input: AsyncIterable<Uint8Array>) {
 const parts: Uint8Array[] = [];
 for await (const part of input) parts.push(part);
 const bytes = Buffer.concat(parts), end = bytes.indexOf(10);
 return { request: WorkerRequestSchema.parse(JSON.parse(bytes.subarray(0, end).toString())), body: bytes.subarray(end + 1) };
}
test("submits the saved exact request and binary source once over fixed SSH, then records the matched receipt", async () => {
 const { context, input } = await fixture();
 const signal = new AbortController().signal;
 let seen!: WorkerRequest;
 const runner: SshRunner = async invocation => {
  const { request, body } = await decode(invocation.input);
  seen = request;
  expect(invocation.signal).toBe(signal);
  expect(invocation.timeoutMs).toBeLessThanOrEqual(120_000);
  expect(invocation.args).toContain("StrictHostKeyChecking=yes");
  expect(invocation.args).toContain("ForwardAgent=no");
  expect(invocation.args.slice(-2)).toEqual([target.target, "'/opt/ranger' 'remote-test' 'worker-stdio' '--config' '/private/path with spaces'"]);
  expect(body).toEqual(source);
  expect(request.acceptsBlockedReport).toBe(true);
  expect(request.sourceDigest).toBe(workerBundleDigest(body));
  expect(request.sourceBytes).toBe(body.length);
  expect(JSON.stringify(request)).not.toContain("local-credential");
  const path = join(context.stateRoot, request.jobId + ".request.json");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(request);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  return { code: 0, stdout: JSON.stringify(response(request)) + "\n" };
 };
 const result = await createSshWorkerTransport(target, { ...context, runner, signal, acceptsBlockedReport: true }).run(input);
 expect(result).toMatchObject({ code: 0, stdout: "", workerHead: "d".repeat(40) });
 expect(await readFile(input.returnBundle)).toEqual(returned);
 const saved = join(context.stateRoot, seen.jobId + ".receipt.json");
 expect(JSON.parse(await readFile(saved, "utf8"))).toEqual(response(seen).receipt);
 expect((await stat(saved)).mode & 0o777).toBe(0o600);
});

test("transport callers keep the legacy request header unless they opt into blocked reports", async () => {
 const { context, input } = await fixture();
 let seen!: WorkerRequest;
 const runner: SshRunner = async invocation => {
  const { request } = await decode(invocation.input);
  seen = request;
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 await createSshWorkerTransport(target, { ...context, runner }).run(input);
 expect(seen).not.toHaveProperty("acceptsBlockedReport");
 const record = await lookupPlacement(context.stateRoot, seen.jobId);
 expect(record).toMatchObject({ mode: "default", status: "receipt", generation: context.generation });
 expect(record?.attemptId).toBeUndefined();
 expect(record?.sessionId).toBeUndefined();
});

test("SSH and adoption use the same deadline capped by the pass and the configured target", async () => {
 for (const available of [25_000, 90_000]) {
  const { context, input } = await fixture();
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const expected = now + Math.min(available, 60_000);
  let seen!: WorkerRequest;
  let remaining = 0;
  const runner: SshRunner = async invocation => {
   const { request } = await decode(invocation.input);
   seen = request;
   remaining = invocation.timeoutMs;
   return { code: 0, stdout: JSON.stringify(response(request)) };
  };
  try {
   const transport = createSshWorkerTransport({ ...target, timeoutSeconds: 60 }, { ...context, runner });
   const result = await transport.run({ ...input, deadlineMs: now + available });
   expect(seen.deadlineMs).toBe(expected);
   expect(remaining).toBe(expected - now);
   expect(result.deadlineMs).toBe(expected);
  } finally { clock.mockRestore(); }
 }
});

test("a deadline exhausted by bundle preparation never sends or reserves the request", async () => {
 const { context, input } = await fixture();
 let sends = 0;
 const runner: SshRunner = async () => { sends++; return { code: 1, stdout: "" }; };
 const transport = createSshWorkerTransport(target, { ...context, runner });
 await expect(transport.run({ ...input, deadlineMs: Date.now() })).rejects.toThrow("expired before SSH");
 expect(sends).toBe(0);
 expect(await readdir(context.stateRoot)).toEqual(["source.bundle"]);
});

test("a failed disconnect observation preserves the pending scope and the original recovery instructions", async () => {
 const { context, input } = await fixture();
 const runner: SshRunner = async () => {
  await chmod(join(context.stateRoot, "worker-submissions.sqlite"), 0o644);
  return { code: 255, stdout: "" };
 };
 const warning = spyOn(console, "warn").mockImplementation(() => {});
 try {
  await expect(createSshWorkerTransport(target, { ...context, runner }).run(input)).rejects.toThrow("Look up saved job");
  expect(warning.mock.calls).toEqual([["Ranger could not record placement disconnection."]]);
  await chmod(join(context.stateRoot, "worker-submissions.sqlite"), 0o600);
  await expect(createSshWorkerTransport(target, { ...context, runner }).run(input)).rejects.toThrow("unresolved submission");
 } finally { warning.mockRestore(); }
});

test("lost reply fences later generations until a header-only lookup recovers the original receipt", async () => {
 const { context, input } = await fixture();
 const calls: WorkerRequest[] = [];
 const runner: SshRunner = async invocation => {
  const { request, body } = await decode(invocation.input);
  calls.push(request);
  expect(body).toEqual(calls.length === 1 ? source : Buffer.alloc(0));
  return { code: calls.length === 1 ? 255 : 0, stdout: JSON.stringify(response(request)) };
 };
 const ctx = { ...context, runner };
 await expect(createSshWorkerTransport(target, ctx).run(input)).rejects.toThrow();
 await expect(createSshWorkerTransport(target, { ...ctx, generation: 4 }).run(input)).rejects.toThrow();
 expect(calls).toHaveLength(1);
 expect((await readdir(context.stateRoot)).some(file => file.endsWith(".receipt.json"))).toBe(false);
 await rm(input.sourceBundle);
 const jobId = calls[0].jobId;
 await expect(lookupSshWorkerPass(target, { ...ctx, generation: 4 }, jobId)).rejects.toThrow();
 await expect(lookupSshWorkerPass(target, { ...ctx, scopeId: "../path" }, jobId)).rejects.toThrow();
 const read = async () => observedEvidence(context.stateRoot, (await lookupPlacement(context.stateRoot, jobId))!);
 expect((await lookupPlacement(context.stateRoot, jobId))?.status).toBe("pending");
 expect(await read()).toEqual({ receipt: "unknown", disconnected: true });
 const recovered = await lookupSshWorkerPass(target, ctx, jobId);
 expect((await lookupPlacement(context.stateRoot, jobId))?.status).toBe("receipt");
 expect(calls).toEqual([calls[0], calls[0]]);
 expect(recovered.bundle).toEqual(returned);
 expect(recovered.receipt).toEqual(response(calls[0]).receipt);
 expect(await read()).toEqual({ receipt: "validated", revision: response(calls[0]).receipt.workerHead });
 await lookupSshWorkerPass(target, ctx, jobId);
 expect(await read()).toEqual({ receipt: "validated", revision: response(calls[0]).receipt.workerHead });
 const path = join(context.stateRoot, jobId + ".receipt.json");
 for (const change of [{ workerHead: "e".repeat(40) }, { generation: 9 }, { requestDigest: calls[0].sourceDigest }, { executorId: "another" }]) {
  await writeFile(path, JSON.stringify({ ...recovered.receipt, ...change }));
  expect(await read()).toEqual({ receipt: "invalid" });
 }
});
test("refuses mismatched, truncated, noncanonical or noisy responses without publishing evidence", async () => {
 for (const change of [
  (r: ReturnType<typeof response>) => ({ ...r, receipt: { ...r.receipt, executorId: "other" } }),
  (r: ReturnType<typeof response>) => ({ ...r, receipt: { ...r.receipt, requestDigest: workerBundleDigest(source) } }),
  (r: ReturnType<typeof response>) => ({ ...r, bundle: "QQ==" }),
  (r: ReturnType<typeof response>) => ({ ...r, bundle: r.bundle.slice(0, -4) + "Ch==" }),
  (r: ReturnType<typeof response>) => ({ ...r, bundle: r.bundle + "!" }),
  (r: ReturnType<typeof response>) => ({ ...r, bundle: null }),
  (r: ReturnType<typeof response>) => ({ ...r, stdout: "sensitive log" }),
  () => null,
 ]) {
  const { context, input } = await fixture();
  const runner: SshRunner = async invocation => {
   const { request } = await decode(invocation.input);
   return { code: 0, stdout: JSON.stringify(change(response(request))) };
  };
  await expect(createSshWorkerTransport(target, { ...context, runner }).run(input)).rejects.toThrow();
  expect((await readdir(context.stateRoot)).filter(file => file.endsWith(".receipt.json") || file === "out.bundle")).toEqual([]);
 }
});
test("rejects unsafe state, an aborted submit and the wrong repository before SSH", async () => {
 const { context, input } = await fixture();
 let calls = 0;
 const runner: SshRunner = async () => { calls++; throw Error("unexpected SSH"); };
 const run = async (change: Partial<typeof context> & { signal?: AbortSignal }) =>
  createSshWorkerTransport(target, { ...context, ...change, runner }).run(input);
 await expect(run({ repository: "github:github.com/example/other" })).rejects.toThrow();
 await expect(run({ signal: AbortSignal.abort() })).rejects.toThrow();
 await chmod(context.stateRoot, 0o755);
 await expect(run({})).rejects.toThrow();
 expect(calls).toBe(0);
});
test("a bundle snapshot excludes links, empty and oversized input", async () => {
 const { input } = await fixture();
 await symlink(input.sourceBundle, input.returnBundle);
 await expect(readBundleSnapshot(input.returnBundle)).rejects.toThrow();
 await rm(input.returnBundle);
 await link(input.sourceBundle, input.returnBundle);
 await expect(readBundleSnapshot(input.returnBundle)).rejects.toThrow();
 await rm(input.returnBundle);
 for (const size of [0, SSH_LIMITS.bundleBytes + 1]) {
  await truncate(input.sourceBundle, size);
  await expect(readBundleSnapshot(input.sourceBundle)).rejects.toThrow();
 }
});
test("only one concurrent generation submits and a confirmed failure releases the scope", async () => {
 const { context, input } = await fixture();
 let enter!: () => void;
 const entered = new Promise<void>(resolve => { enter = resolve; });
 let resume!: () => void;
 const barrier = new Promise<void>(resolve => { resume = resolve; });
 let firstId = "";
 let calls = 0;
 const runner: SshRunner = async invocation => {
  calls++;
  const { request } = await decode(invocation.input);
  if (calls === 1) firstId = request.jobId;
  enter();
  await barrier;
  const receipt = { ...response(request).receipt, code: 1, workerHead: null, returnDigest: null };
  return { code: 0, stdout: JSON.stringify({ receipt, bundle: null }) };
 };
 const first = createSshWorkerTransport(target, { ...context, runner }).run(input);
 await entered;
 const second = createSshWorkerTransport(target, { ...context, runner, generation: 4 });
 try {
  await expect(second.run(input)).rejects.toThrow("unresolved submission");
  expect(calls).toBe(1);
 } finally { resume(); }
 expect((await first).code).toBe(1);
 const original = (await lookupPlacement(context.stateRoot, firstId))!;
 expect(await observedEvidence(context.stateRoot, original)).toEqual({ receipt: "validated", failed: true });
 expect((await second.run(input)).code).toBe(1);
 expect(await observedEvidence(context.stateRoot, original)).toEqual({ receipt: "unknown" });
 expect(calls).toBe(2);
});
test("a late immediate reply remains uncertain even if it contains a valid receipt", async () => {
 const { context, input } = await fixture();
 const runner: SshRunner = async invocation => {
  const { request } = await decode(invocation.input);
  await Bun.sleep(Math.max(1, request.deadlineMs - Date.now() + 1));
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 const transport = createSshWorkerTransport({ ...target, timeoutSeconds: 60 }, { ...context, runner });
 await expect(transport.run({ ...input, opts: { timeoutMs: 75 } })).rejects.toThrow("No verified worker result");
 expect((await readdir(context.stateRoot)).some(file => file.endsWith(".receipt.json"))).toBe(false);
});

test("recovery releases a saved receipt's scope exactly once even when another lookup finishes after the next submission", async () => {
 const { context, input } = await fixture();
 let first!: WorkerRequest;
 let sends = 0;
 let entered!: () => void;
 let resume!: () => void;
 const waiting = new Promise<void>(resolve => { entered = resolve; });
 const barrier = new Promise<void>(resolve => { resume = resolve; });
 let lookups = 0;
 const runner: SshRunner = async invocation => {
  const { request, body } = await decode(invocation.input);
  if (body.length) {
   if (++sends === 1) first = request;
   return { code: 255, stdout: "" };
  }
  if (++lookups === 1) { entered(); await barrier; }
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 const ctx = { ...context, runner };
 const transport = createSshWorkerTransport(target, ctx);
 await expect(transport.run(input)).rejects.toThrow("No verified worker result");
 const receipt = response(first).receipt;
 await writeFile(join(context.stateRoot, first.jobId + ".receipt.json"), JSON.stringify(receipt), { mode: 0o600 });
 const late = lookupSshWorkerPass(target, ctx, first.jobId);
 await waiting;
 try {
  expect((await lookupSshWorkerPass(target, ctx, first.jobId)).receipt).toEqual(receipt);
  await expect(transport.run(input)).rejects.toThrow("No verified worker result");
 } finally { resume(); }
 expect((await late).receipt).toEqual(receipt);
 await expect(transport.run(input)).rejects.toThrow("unresolved submission");
 expect(sends).toBe(2);
});

for (const step of ["saving a request", "checking generation"]) {
 test(`expiry while ${step} releases its reservation before SSH`, async () => {
  const { context, input } = await fixture();
  let sends = 0;
  const runner: SshRunner = async invocation => {
   sends++;
   const { request } = await decode(invocation.input);
   return { code: 0, stdout: JSON.stringify(response(request)) };
  };
  const now = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(now);
  const expire = () => { clock.mockReturnValue(now + input.opts.timeoutMs); };
  const fence = step === "checking generation" ? expire : undefined;
  if (!fence) clock.mockReturnValueOnce(now).mockReturnValue(now + input.opts.timeoutMs);
  try {
   await expect(createSshWorkerTransport(target, { ...context, runner, fence }).run(input)).rejects.toThrow("expired before SSH");
  } finally { clock.mockRestore(); }
  expect(sends).toBe(0);
  expect((await createSshWorkerTransport(target, { ...context, runner }).run(input)).code).toBe(0);
  expect(sends).toBe(1);
 });
}

test("a definitive abort after reservation but before SSH does not strand the scope", async () => {
 const { context, input } = await fixture();
 const control = new AbortController();
 let sends = 0;
 const runner: SshRunner = async invocation => {
  sends++;
  const { request } = await decode(invocation.input);
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 let checks = 0;
 const transport = createSshWorkerTransport(target, { ...context, runner, get signal() {
  if (++checks === 2) control.abort();
  return control.signal;
 } });
 await expect(transport.run(input)).rejects.toThrow("aborted");
 expect(sends).toBe(0);
 expect((await createSshWorkerTransport(target, { ...context, runner }).run(input)).code).toBe(0);
});

test("only a matching durable refusal releases a submitted job, including recovered refusals", async () => {
 for (const action of ["refused", "mismatch", "lost", "malformed", "nonzero"]) {
  const { context, input } = await fixture();
  let first!: WorkerRequest;
  let sends = 0;
  const runner: SshRunner = async invocation => {
   const { request, body } = await decode(invocation.input);
   if (body.length && ++sends > 1) return { code: 0, stdout: JSON.stringify(response(request)) };
   first = request;
   const requestDigest = action === "mismatch" ? workerBundleDigest(source) : workerRequestDigest(request);
   const code = action === "nonzero" || (action === "lost" && body.length) ? 255 : 0;
   return { code, stdout: JSON.stringify({ refused: true, requestDigest, ...(action === "malformed" && { extra: true }) }) };
  };
  const ctx = { ...context, runner };
  const transport = createSshWorkerTransport(target, ctx);
  await expect(transport.run(input)).rejects.toThrow(action === "refused" ? "refused" : "No verified worker result");
  if (action === "lost") await expect(lookupSshWorkerPass(target, ctx, first.jobId)).rejects.toThrow("refused");
  const saved = await lookupPlacement(context.stateRoot, first.jobId);
  expect(saved?.status).toBe(action === "refused" || action === "lost" ? "refused" : "pending");
  if (action === "refused" || action === "lost") expect((await transport.run(input)).code).toBe(0);
  else await expect(transport.run(input)).rejects.toThrow("unresolved submission");
 }
});

test("the submission database must be a private single-link regular file", async () => {
 for (const unsafe of ["public", "hardlink", "symlink"]) {
  const { context, input } = await fixture();
  const path = join(context.stateRoot, "worker-submissions.sqlite");
  const other = join(context.stateRoot, "other");
  await writeFile(other, "", { mode: 0o600 });
  if (unsafe === "public") { await writeFile(path, ""); await chmod(path, 0o644); }
  else if (unsafe === "hardlink") await link(other, path);
  else await symlink(other, path);
  let sends = 0;
  const runner: SshRunner = async () => { sends++; return { code: 255, stdout: "" }; };
  await expect(createSshWorkerTransport(target, { ...context, runner }).run(input)).rejects.toThrow();
  expect(sends).toBe(0);
 }
});

test("a conflicting local receipt retains the reservation after lookup", async () => {
 const { context, input } = await fixture();
 let job!: WorkerRequest;
 let sends = 0;
 const runner: SshRunner = async invocation => {
  const { request, body } = await decode(invocation.input);
  if (body.length) { sends++; job = request; return { code: 255, stdout: "" }; }
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 const ctx = { ...context, runner };
 const transport = createSshWorkerTransport(target, ctx);
 await expect(transport.run(input)).rejects.toThrow("No verified worker result");
 const receipt = { ...response(job).receipt, workerHead: "f".repeat(40) };
 await writeFile(join(context.stateRoot, job.jobId + ".receipt.json"), JSON.stringify(receipt), { mode: 0o600 });
 await expect(lookupSshWorkerPass(target, ctx, job.jobId)).rejects.toThrow("Conflicting saved worker receipt");
 await expect(transport.run(input)).rejects.toThrow("unresolved submission");
 expect(sends).toBe(1);
});
test("supersession after reservation prevents SSH launch and releases this submission", async () => {
 const { context, input } = await fixture();
 let launches = 0;
 const runner: SshRunner = async invocation => {
  launches++;
  const { request } = await decode(invocation.input);
  return { code: 0, stdout: JSON.stringify(response(request)), stderr: "" };
 };
 const fence = () => { throw Error("generation superseded"); };
 await expect(createSshWorkerTransport(target, { ...context, runner, fence }).run(input)).rejects.toThrow("before SSH");
 expect(launches).toBe(0);
 const request = (await readdir(context.stateRoot)).find(file => file.endsWith(".request.json"))!;
 expect((await lookupPlacement(context.stateRoot, request.split(".")[0]))?.status).toBe("not-sent");
 expect((await createSshWorkerTransport(target, { ...context, runner }).run(input)).code).toBe(0);
 expect(launches).toBe(1);
});
test("a rejected SSH process registration before stdin leaves no pending submission", async () => {
 const { context, input } = await fixture();
 let sends = 0;
 const runner: SshRunner = async invocation => {
  invocation.onSpawn?.(123);
  const { request } = await decode(invocation.input);
  sends++;
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 const transport = createSshWorkerTransport(target, { ...context, runner });
 const onSpawn = () => { throw Error("journal superseded"); };
 await expect(transport.run({ ...input, opts: { ...input.opts, onSpawn } })).rejects.toThrow("before submission");
 expect(sends).toBe(0);
 expect((await transport.run(input)).code).toBe(0);
});

const liveWork = { attemptId: "1".repeat(32), sessionId: "2".repeat(32) };

test("a released attempt stays on its executor across further passes and session handover", async () => {
 const { context, input } = await fixture();
 const sent: WorkerRequest[] = [];
 const runner: SshRunner = async invocation => {
  const { request } = await decode(invocation.input);
  expect(request).not.toHaveProperty("attemptId");
  expect(request).not.toHaveProperty("sessionId");
  const placement = await lookupPlacement(context.stateRoot, request.jobId);
  expect(placement).toMatchObject({
   mode: "default", repository: target.repository, executorId: target.executorId, status: "pending",
   requestId: request.jobId, jobId: request.jobId, requestDigest: workerRequestDigest(request),
   scopeId: context.scopeId, generation: context.generation,
   attemptId: liveWork.attemptId, sessionId: sent.length ? "3".repeat(32) : liveWork.sessionId,
  });
  expect(placement?.targets).toEqual([{ executorId: target.executorId, decision: "selected" }]);
  sent.push(request);
  const receipt = { ...response(request).receipt, code: 1, workerHead: null, returnDigest: null };
  return { code: 0, stdout: JSON.stringify({ receipt, bundle: null }) };
 };
 const ctx = { ...context, runner, liveWork };
 await createSshWorkerTransport(target, ctx).run(input);
 const next = { ...ctx, liveWork: { ...liveWork, sessionId: "3".repeat(32) } };
 await expect(createSshWorkerTransport({ ...target, executorId: "other" }, next).run(input)).rejects.toThrow("conflicting assignment");
 await createSshWorkerTransport(target, next).run(input);
 expect(sent.map(r => r.executorId)).toEqual([target.executorId, target.executorId]);
 expect(sent[0].jobId).not.toBe(sent[1].jobId);
 for (const request of sent) {
  expect(await lookupPlacement(context.stateRoot, request.jobId)).toMatchObject({
   status: "receipt", executorId: target.executorId, attemptId: liveWork.attemptId,
  });
 }
});

test("lookup rejects a saved request redirected after a lost reply before contacting the substitute", async () => {
 const { context, input } = await fixture();
 const sent: WorkerRequest[] = [];
 const runner: SshRunner = async invocation => {
  sent.push((await decode(invocation.input)).request);
  return { code: 255, stdout: "" };
 };
 const ctx = { ...context, runner, liveWork };
 await expect(createSshWorkerTransport(target, ctx).run(input)).rejects.toThrow("No verified worker result");
 const job = sent[0];
 const elsewhere = { ...target, executorId: "other" };
 await writeFile(join(context.stateRoot, job.jobId + ".request.json"), JSON.stringify({ ...job, executorId: elsewhere.executorId }));
 await expect(lookupSshWorkerPass(elsewhere, ctx, job.jobId)).rejects.toThrow("identity mismatch");
 expect(sent).toHaveLength(1);
});

async function poolFixture() {
 const { context, input } = await fixture();
 const { configFile: config, configure, sample, targets: members } = await workerPool(context.stateRoot, context.repository, async () => {
  throw Error("Synthetic wire reply expected");
 });
 const submissions: WorkerRequest[] = [];
 const runner: SshRunner = async invocation => {
  const { request } = await decode(invocation.input);
  submissions.push(request);
  const reply = response(request);
  return { code: 0, stdout: JSON.stringify({ ...reply, receipt: { ...reply.receipt, cleanupConfirmed: true, cleanupAt: Date.now() } }) };
 };
 const owner = { ...context, liveWork: { attemptId: "attempt", sessionId: "session" }, runner };
 return { config, configure, sample, members, context: owner, input, submissions };
}

test("only the selected member can shorten the worker deadline", async () => {
 for (const selected of ["first", "second"]) {
  const f = await poolFixture();
  f.members[0].endpoint.timeoutSeconds = 60;
  await f.configure();
  const transport = await configuredWorkerTransport(f.config, { ...f.context, placement: { target: selected } });
  const start = Date.now();
  const result = await transport.run(f.input);
  const allowance = selected === "first" ? 60_000 : 120_000;
  expect(f.submissions[0].deadlineMs).toBeGreaterThanOrEqual(start + allowance);
  expect(f.submissions[0].deadlineMs).toBeLessThanOrEqual(Date.now() + allowance);
  expect(result.deadlineMs).toBe(f.submissions[0].deadlineMs);
 }
});

test("the private pool honors the default, exact and automatic choices with released aliases", async () => {
 for (const placement of [undefined, { target: "second" }, { target: "auto", exclude: ["first"] }]) {
  const f = await poolFixture();
  const transport = await configuredWorkerTransport(f.config, { ...f.context, placement });
  expect((await transport.run(f.input)).code).toBe(0);
  const [request] = f.submissions;
  expect(request).toMatchObject({ executorId: placement ? "executor-1" : "executor-0", requiresSharedSlot: true });
  expect(request.capacityProofDigest).toBe("sha256:" + "d".repeat(64));
  expect(JSON.stringify(request)).not.toMatch(/Birch|Atlas|host-|capacityFile/);
  const saved = await lookupPlacement(f.context.stateRoot, request.jobId);
  expect(saved?.targets.at(-1)).toMatchObject({ alias: placement ? "Birch" : "Atlas", decision: "selected" });
  const member = f.members[placement ? 1 : 0];
  expect(await readWorkerSshTarget(f.config, { stateRoot: f.context.stateRoot, jobId: request.jobId })).toEqual({ ...member.endpoint, hostId: member.hostId });
 }
});

test("legacy endpoints, pool exclusions and mismatched or stale evidence cannot bypass placement", async () => {
 const f = await poolFixture();
 const request = async () => (await configuredWorkerTransport(f.config, { ...f.context, placement: { target: "first" } })).run(f.input);
 await f.configure({ exclude: ["first"] });
 await expect(request()).rejects.toThrow("No eligible worker executor (excluded)");
 await f.configure();
 await f.sample(0, { observedAt: Date.now() - 35_000, validUntil: Date.now() - 10_000 });
 await expect(request()).rejects.toThrow("No eligible worker executor (stale)");
 await f.sample(0);
 await f.configure({ targets: [{ ...f.members[0], capacityFile: f.members[1].capacityFile }] });
 await expect(request()).rejects.toThrow(WorkerSubmissionRefused);
 await writeFile(f.config, JSON.stringify(target));
 await expect(request()).rejects.toThrow(WorkerSubmissionRefused);
 expect(f.submissions).toEqual([]);
});

test.each([{}, { cleanupConfirmed: true, cleanupAt: 1 }])("invalid cleanup %j cannot release a pooled assignment", async proof => {
 const f = await poolFixture();
 let job = "";
 const runner: SshRunner = async invocation => {
  const { request } = await decode(invocation.input);
  job = request.jobId;
  const reply = response(request);
  return { code: 0, stdout: JSON.stringify({ ...reply, receipt: { ...reply.receipt, ...proof } }) };
 };
 const transport = await configuredWorkerTransport(f.config, { ...f.context, runner });
 await expect(transport.run(f.input)).rejects.toThrow(WorkerSubmissionPending);
 expect((await lookupPlacement(f.context.stateRoot, job))?.status).toBe("pending");
});

test("real pooled receivers split concurrent work, enforce shared test capacity and retain uncertain cleanup", async () => {
 const { context, input } = await fixture();
 const ready = Promise.withResolvers<boolean>();
 const release = Promise.withResolvers<boolean>();
 let uncertain = false;
 const pool = await workerPool(context.stateRoot, context.repository, async work => {
  if (pool.launches.length === 2) ready.resolve(true);
  await release.promise;
  return { code: 0, workerHead: work.recordedBase, stdout: "", stderr: "", cleanupFailed: uncertain };
 });
 const send = async (id: string, name = "auto") => {
  const transport = await configuredWorkerTransport(pool.configFile, {
   ...context, scopeId: workerBundleDigest(Buffer.from(id)), runner: pool.runner, placement: { target: name },
   liveWork: { attemptId: "attempt-" + id, sessionId: "session-" + id },
  });
  return transport.run(input);
 };
 const passes = Promise.all([send("a"), send("b")]);
 try {
  await Promise.race([ready.promise, passes]);
  expect([...pool.launches].sort()).toEqual(["first", "second"]);
  await expect(send("c")).rejects.toThrow(WorkerSubmissionRefused);
 } finally { release.resolve(true); }
 expect((await passes).map(p => p.code)).toEqual([0, 0]);
 const remoteTest = await acquireCapacity(pool.slots[0]);
 expect(remoteTest).not.toBeNull();
 await expect(send("d", "first")).rejects.toThrow(/busy/);
 await remoteTest?.release();
 uncertain = true;
 await expect(send("e", "first")).rejects.toThrow(WorkerSubmissionPending);
 await expect(send("f", "first")).rejects.toThrow(WorkerSubmissionRefused);
 expect(await acquireCapacity(pool.slots[0])).toBeNull();
 expect(pool.launches).toHaveLength(3);
});

test("operator pool opt-in must agree with the configured file and may not change before submission", async () => {
 const f = await poolFixture();
 await expect(configuredWorkerTransport(f.config, { ...f.context, pool: false })).rejects.toThrow(WorkerSubmissionRefused);
 const transport = await configuredWorkerTransport(f.config, { ...f.context, pool: true });
 await f.configure({ defaultTarget: "second" });
 await expect(transport.run(f.input)).rejects.toThrow(WorkerSubmissionRefused);
 await f.configure({ targets: [f.members[0], { ...f.members[1], hostId: f.members[0].hostId }] });
 await expect(configuredWorkerTransport(f.config, { ...f.context, pool: true })).rejects.toThrow();
 await writeFile(f.config, JSON.stringify(target));
 await expect(configuredWorkerTransport(f.config, { ...f.context, pool: true })).rejects.toThrow(WorkerSubmissionRefused);
 await expect(configuredWorkerTransport(f.config, { ...f.context, pool: false, placement: { target: "auto" } })).rejects.toThrow(WorkerSubmissionRefused);
 expect(f.submissions).toHaveLength(0);
});

async function lostPoolResponse(busy = false) {
 const { context, input } = await fixture();
 const pool = await workerPool(context.stateRoot, context.repository, async work => ({
  code: 0, stdout: "", stderr: "", workerHead: work.recordedBase,
 }));
 const transport = await configuredWorkerTransport(pool.configFile, {
  ...context, pool: true, liveWork: { attemptId: "first", sessionId: "run" }, placement: { target: "second" },
  runner: async invocation => { await pool.runner(invocation); throw Error("Synthetic loss"); },
 });
 const slot = busy ? await acquireCapacity(pool.slots[1]) : undefined;
 if (busy) expect(slot).not.toBeNull();
 try {
  await expect(transport.run(input)).rejects.toThrow(WorkerSubmissionPending);
 } finally { await slot?.release(); }
 const saved = (await readdir(pool.stateRoot)).find(file => file.endsWith(".request.json"));
 if (!saved) throw Error("Missing saved job");
 const jobId = saved.split(".")[0];
 return { context, pool, jobId };
}

test("pooled lookup after a lost response requires the original executor and host even when the default changes", async () => {
 const { context, pool, jobId } = await lostPoolResponse();
 const lookup = { stateRoot: pool.stateRoot, jobId };
 const original = await readWorkerSshTarget(pool.configFile, lookup);
 const invalid = { ...pool.targets[1], hostId: "different" };
 await pool.configure({ targets: [pool.targets[0], invalid] });
 let reads = 0;
 const recover = async () => lookupSshWorkerPass(await readWorkerSshTarget(pool.configFile, lookup), {
  ...context, runner: invocation => { reads++; return pool.runner(invocation); },
 }, jobId);
 await expect(recover()).rejects.toThrow("identity mismatch");
 for (const change of [{ target: "other" }, { remoteCli: "/other" }, { remoteConfig: "/different.json" }]) {
  const second = pool.targets[1];
  await pool.configure({ targets: [pool.targets[0], { ...second, endpoint: { ...second.endpoint, ...change } }] });
  await expect(recover()).rejects.toThrow("identity mismatch");
 }
 expect(reads).toBe(0);
 await pool.configure({ defaultTarget: "second" });
 expect(await readWorkerSshTarget(pool.configFile, lookup)).toEqual(original);
 expect((await recover()).receipt.cleanupConfirmed).toBe(true);
 expect((await recover()).receipt.cleanupConfirmed).toBe(true);
 expect(pool.launches).toEqual(["second"]);
 expect((await lookupPlacement(pool.stateRoot, jobId))?.status).toBe("receipt");
});

test("the same attempt cannot follow a reassigned SSH endpoint after release", async () => {
 const f = await poolFixture();
 const run = async () => (await configuredWorkerTransport(f.config, f.context)).run({ ...f.input, returnBundle: f.input.returnBundle + String(f.submissions.length) });
 expect((await run()).code).toBe(0);
 const first = f.members[0];
 await f.configure({ targets: [{ ...first, endpoint: { ...first.endpoint, target: "other" } }] });
 await expect(run()).rejects.toThrow(WorkerSubmissionPending);
 expect(f.submissions).toHaveLength(1);
});

test("a lost receiver refusal retains the bounded reason on lookup and in the assignment", async () => {
 const { context, pool, jobId } = await lostPoolResponse(true);
 const endpoint = await readWorkerSshTarget(pool.configFile, { stateRoot: pool.stateRoot, jobId });
 await expect(lookupSshWorkerPass(endpoint, { ...context, runner: pool.runner }, jobId)).rejects.toThrow("(busy)");
 expect(await lookupPlacement(pool.stateRoot, jobId)).toMatchObject({ status: "refused", refusalReason: "busy" });
 expect(pool.launches).toEqual([]);
});

test.each([false, true])("interruption during pooled request persistence rolls back admission (saved=%j)", async saved => {
 const f = await poolFixture();
 const { repository, scopeId, generation, stateRoot } = f.context;
 const { prompt, base, recordedBase, fetchedBaseTip, author } = f.input;
 const jobId = crypto.randomUUID();
 const input = { version: 1, jobId, repository, scopeId, generation, prompt, base, recordedBase, fetchedBaseTip, author,
  sourceBytes: source.length, sourceDigest: workerBundleDigest(source), deadlineMs: Date.now() + 60_000 };
 const path = join(stateRoot, jobId + ".request.json");
 const child = Bun.spawn([process.execPath, "-e", `
  import { savePooledRequest } from "./src/remote-test/private-io.ts";
  import { admitPlacement } from "./src/remote-test/placement.ts";
  import { poolCandidates, readWorkerConfig } from "./src/remote-test/worker-pool.ts";
  const { stateRoot, input, config, path, saved } = JSON.parse(process.argv[1]);
  await admitPlacement(stateRoot, input, {
   target: "first", attemptId: "attempt", sessionId: "session",
   candidates: await poolCandidates(await readWorkerConfig(config), Date.now()),
   saveRequest(request) {
    if (saved) savePooledRequest(path, request);
    process.exit(23);
   },
  });
 `, JSON.stringify({ stateRoot, input, config: f.config, path, saved })], { stderr: "inherit" });
 expect(await child.exited).toBe(23);
 expect(await lookupPlacement(stateRoot, jobId)).toBeNull();
 expect(await Bun.file(path).exists()).toBe(saved);
 if (saved) {
  const original = await readWorkerSshTarget(f.config, { stateRoot, jobId });
  await expect(lookupSshWorkerPass(original, f.context, jobId)).rejects.toThrow("identity mismatch");
 }
 expect(f.submissions).toHaveLength(0);
 const transport = await configuredWorkerTransport(f.config, { ...f.context, placement: { target: "first" } });
 expect((await transport.run(f.input)).code).toBe(0);
 const [sent] = f.submissions;
 const requestFile = join(stateRoot, sent.jobId + ".request.json");
 expect((await stat(requestFile)).mode & 0o777).toBe(0o600);
 expect(await Bun.file(requestFile).json()).toEqual(sent);
});

async function mixedPool() {
 const f = await poolFixture();
 const { stateRoot, repository } = f.context;
 const connector = join(stateRoot, "connector");
 const endpoint = {
  transport: "unix", executorId: f.members[0].endpoint.executorId, repository, timeoutSeconds: 600,
  socketPath: join(stateRoot, "worker.sock"), receiverUid: 12345, connector, connectorSha256: "a".repeat(64),
 };
 const configure = (change = {}) => f.configure({ targets: [{ ...f.members[0], endpoint: { ...endpoint, ...change } }, f.members[1]] });
 await configure();
 const sample = () => f.sample(0, { linux: undefined });
 await sample();
 return { ...f, endpoint, configure, sample };
}

test("a mixed pool keeps SSH placement and rejects ambiguous local endpoints", async () => {
 const f = await mixedPool();
 const transport = await configuredWorkerTransport(f.config, { ...f.context, placement: { target: "second" } });
 expect((await transport.run(f.input)).code).toBe(0);
 expect(f.submissions.map(r => r.executorId)).toEqual(["executor-1"]);
 for (const change of [
  { target: "override" }, { receiverUid: 0 }, { receiverUid: 4294967295 }, { connector: "relative" },
  { connectorSha256: undefined }, { socketPath: "/foo/../bar" }, { socketPath: "/" + "x".repeat(103) },
 ]) {
  await f.configure(change);
  await expect(configuredWorkerTransport(f.config, f.context)).rejects.toThrow();
 }
 const [first, second] = f.members;
 await writeFile(f.config, JSON.stringify({ defaultTarget: first.handle, targets: [
  { ...first, endpoint: f.endpoint },
  { ...second, endpoint: { ...f.endpoint, executorId: second.endpoint.executorId, socketPath: "/other.sock" } },
 ] }));
 await expect(configuredWorkerTransport(f.config, f.context)).rejects.toThrow("distinct worker hosts");
 await writeFile(f.config, JSON.stringify(f.endpoint));
 await expect(configuredWorkerTransport(f.config, f.context)).rejects.toThrow();
});

test("local connector pin mismatch refuses before sending and never falls back to SSH", async () => {
 const f = await mixedPool();
 await writeFile(f.endpoint.connector, "#!/bin/sh\nexit 0\n", { mode: 0o500 });
 const transport = await configuredWorkerTransport(f.config, f.context);
 await expect(transport.run(f.input)).rejects.toThrow("connector");
 expect(f.submissions).toHaveLength(0);
});

test("a private connector inside a replaceable parent fails closed", async () => {
 const f = await mixedPool();
 const outer = join(f.context.stateRoot, "first");
 const inner = await mkdtemp(join(outer, "bin-"));
 const connector = join(inner, "connector");
 const bytes = Buffer.from("#!/bin/sh\nexit 0\n");
 await writeFile(connector, bytes, { mode: 0o500 });
 await chmod(outer, 0o777);
 await f.configure({ connector, connectorSha256: createHash("sha256").update(bytes).digest("hex") });
 const transport = await configuredWorkerTransport(f.config, f.context);
 await expect(transport.run(f.input)).rejects.toThrow("connector");
 expect(f.submissions).toHaveLength(0);
});

test("a mixed pool recovers a disconnected socket submission only from its pinned endpoint", async () => {
 const f = await mixedPool();
 const { stateRoot } = f.context;
 const receiver = join(stateRoot, "fixture-receiver"), config = join(stateRoot, "receiver.json");
 await writeFile(config, "{}", { mode: 0o600 });
 await writeFile(receiver, `#!/bin/sh
set -eu
if test -e "$3.reply"; then
 cat > "$3.lookup"
 cat "$3.reply"
else
 cat > "$3.submit"
fi
`, { mode: 0o500 });
 await withWorkerSocket(receiver, config, async ({ binary, socket, uid }) => {
  await chmod(binary, 0o500);
  const pins = { connector: binary, socketPath: socket, receiverUid: uid, connectorSha256: createHash("sha256").update(await readFile(binary)).digest("hex") };
  await f.configure(pins);
  await f.sample();
  const transport = await configuredWorkerTransport(f.config, f.context);
  await expect(transport.run(f.input)).rejects.toThrow(WorkerSubmissionPending);
  const bytes = await readFile(config + ".submit");
  const end = bytes.indexOf(10) + 1;
  const request = WorkerRequestSchema.parse(JSON.parse(bytes.subarray(0, end).toString()));
  expect(bytes.subarray(end)).toEqual(source);
  expect(request).toMatchObject({ executorId: "executor-0", requiresSharedSlot: true });
  const { jobId } = request;
  const pending = (await lookupPlacement(stateRoot, jobId))!;
  expect(pending.status).toBe("pending");
  expect(await observedEvidence(stateRoot, pending)).toEqual({ receipt: "unknown", disconnected: true });
  const recover = async () => lookupSshWorkerPass(await readWorkerSshTarget(f.config, { stateRoot, jobId }), {
   fromSavedRequest: true, stateRoot,
  }, jobId);
  const reply = response(request);
  await writeFile(config + ".reply", JSON.stringify({ ...reply, receipt: { ...reply.receipt, cleanupConfirmed: true, cleanupAt: Date.now() } }));
  for (const change of [{ connector: "/different" }, { socketPath: "/elsewhere" }, { receiverUid: uid + 1 }, { connectorSha256: "b".repeat(64) }]) {
   await f.configure({ ...pins, ...change });
   await expect(recover()).rejects.toThrow("identity mismatch");
  }
  await f.configure(pins);
  expect((await recover()).bundle).toEqual(returned);
  expect(await readFile(config + ".lookup")).toEqual(bytes.subarray(0, end));
  expect((await lookupPlacement(stateRoot, jobId))?.status).toBe("receipt");
  expect(f.submissions).toHaveLength(0);
 });
});

test("a legacy SSH request cannot be recovered through a local endpoint reusing the executor ID", async () => {
 const f = await mixedPool();
 const legacy = f.members[0].endpoint;
 const runner: SshRunner = async ({ input }) => {
  const { request } = await decode(input);
  f.submissions.push(request);
  return { code: 0, stdout: JSON.stringify(response(request)) };
 };
 const context = { ...f.context, runner };
 const result = await createSshWorkerTransport(legacy, context).run(f.input);
 expect(result.code).toBe(0);
 const [request] = f.submissions;
 expect(request.requiresSharedSlot).toBeUndefined();
 const { jobId } = request;
 const endpoint = await readWorkerSshTarget(f.config, { stateRoot: f.context.stateRoot, jobId });
 await expect(lookupSshWorkerPass(endpoint, f.context, jobId)).rejects.toThrow("identity mismatch");
 expect(f.submissions).toHaveLength(1);
 expect((await lookupSshWorkerPass(legacy, context, jobId)).receipt.jobId).toBe(jobId);
});
