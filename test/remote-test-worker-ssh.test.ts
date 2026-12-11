import { afterEach, expect, test } from "bun:test";
import { chmod, link, mkdtemp, readFile, readdir, realpath, rm, stat, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { readBundleSnapshot, type SshRunner } from "../src/remote-test/ssh-client.ts";
import { SSH_LIMITS } from "../src/remote-test/ssh-protocol.ts";
import { workerBundleDigest, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import { WorkerRequestSchema, type WorkerRequest } from "../src/remote-test/worker-request.ts";
import { createSshWorkerTransport, lookupSshWorkerPass } from "../src/remote-test/worker-ssh.ts";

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
  expect(request.sourceDigest).toBe(workerBundleDigest(body));
  expect(request.sourceBytes).toBe(body.length);
  expect(JSON.stringify(request)).not.toContain("local-credential");
  const path = join(context.stateRoot, request.jobId + ".request.json");
  expect(JSON.parse(await readFile(path, "utf8"))).toEqual(request);
  expect((await stat(path)).mode & 0o777).toBe(0o600);
  return { code: 0, stdout: JSON.stringify(response(request)) + "\n" };
 };
 const result = await createSshWorkerTransport(target, { ...context, runner, signal }).run(input);
 expect(result).toMatchObject({ code: 0, stdout: "", workerHead: "d".repeat(40) });
 expect(await readFile(input.returnBundle)).toEqual(returned);
 const saved = join(context.stateRoot, seen.jobId + ".receipt.json");
 expect(JSON.parse(await readFile(saved, "utf8"))).toEqual(response(seen).receipt);
 expect((await stat(saved)).mode & 0o777).toBe(0o600);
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
 const recovered = await lookupSshWorkerPass(target, ctx, jobId);
 expect(calls).toEqual([calls[0], calls[0]]);
 expect(recovered.bundle).toEqual(returned);
 expect(recovered.receipt).toEqual(response(calls[0]).receipt);
});
test("refuses mismatched, truncated, noncanonical or noisy responses without publishing evidence", async () => {
 for (const change of [
  (r: ReturnType<typeof response>) => ({ ...r, receipt: { ...r.receipt, executorId: "other" } }),
  (r: ReturnType<typeof response>) => ({ ...r, receipt: { ...r.receipt, requestDigest: workerBundleDigest(source) } }),
  (r: ReturnType<typeof response>) => ({ ...r, bundle: "QQ==" }),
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
 let calls = 0;
 const runner: SshRunner = async invocation => {
  calls++;
  const { request } = await decode(invocation.input);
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
 expect((await second.run(input)).code).toBe(1);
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
