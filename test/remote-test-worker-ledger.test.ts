import { afterEach, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, stat, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WorkerNotLaunched, lookupRecordedPass, runRecordedPass, workerBundleDigest, workerRequestDigest, type RecordedPass } from "../src/remote-test/worker-ledger.ts";
import { WorkerRequestSchema, type WorkerRequest } from "../src/remote-test/worker-request.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });
const digest = (value: string) => "sha256:" + createHash("sha256").update(value).digest("hex");
const file = (root: string) => join(root, "worker-passes.sqlite");
async function fixture() {
 const root = await mkdtemp(join(tmpdir(), "worker-ledger-"));
 roots.push(root);
 const request: WorkerRequest = {
  version: 1, jobId: randomUUID(), generation: 2, executorId: "box", base: "main",
  repository: "github:github.com/example/project", scopeId: digest("scope"),
  recordedBase: "a".repeat(40), fetchedBaseTip: null, prompt: "private briefing text",
  author: { name: "Worker", email: "worker@example.test" }, sourceDigest: digest("input"), sourceBytes: 5, deadlineMs: Date.now() + 60_000,
 };
 return { root, request };
}
function result(request: WorkerRequest, code = 0): RecordedPass {
 const bundle = code === 0 ? Buffer.from("output") : null;
 return { bundle, receipt: {
  version: 1, jobId: request.jobId, generation: request.generation, executorId: request.executorId,
  sourceDigest: request.sourceDigest, requestDigest: workerRequestDigest(request),
  returnDigest: bundle === null ? null : workerBundleDigest(bundle), code, workerHead: code === 0 ? "b".repeat(40) : null,
  measurements: { startMs: 0, cloneMs: 1, dependencyMs: null, workerMs: 3, returnMs: 4, peakMemoryBytes: null },
  egress: { upstreamHost: "api.openai.com", requests: 1, bytes: 10, refused: 0 },
 } };
}
const neverLaunch = async (): Promise<never> => { throw Error("unexpected launch"); };

test("a second process recovers the exact result after a lost reply and a duplicate runs once", async () => {
 const { root, request } = await fixture();
 expect(await lookupRecordedPass(root, request)).toBeNull();
 expect(workerRequestDigest(request)).toBe(digest(JSON.stringify(WorkerRequestSchema.parse(request))));
 expect(workerBundleDigest(Buffer.from("output"))).toBe(digest("output"));
 let count = 0;
 const launch = async () => { count++; return { ...result(request), stdout: "private debugging text" }; };
 await runRecordedPass(root, request, launch);
 const child = Bun.spawn([process.execPath, "-e", `
  import { lookupRecordedPass } from "./src/remote-test/worker-ledger.ts";
  const r = await lookupRecordedPass(process.argv[1], JSON.parse(process.argv[2]));
  console.log(JSON.stringify({receipt:r.receipt, data:r.bundle.toString("hex")}));
 `, root, JSON.stringify(request)], { stdout: "pipe", stderr: "inherit" });
 const output = await new Response(child.stdout).text();
 expect(await child.exited).toBe(0);
 expect(JSON.parse(output)).toEqual({ receipt: result(request).receipt, data: Buffer.from("output").toString("hex") });
 expect(await runRecordedPass(root, request, launch)).toEqual(result(request));
 expect(count).toBe(1);
 expect((await stat(file(root))).mode & 0o777).toBe(0o600);
 expect((await readFile(file(root))).toString()).not.toContain("private");
});

test("a busy refusal survives replay without fencing an earlier generation that still owns the slot", async () => {
 const { root, request } = await fixture();
 const declined = { ...request, generation: request.generation + 1, jobId: randomUUID() };
 const entered = Promise.withResolvers<undefined>(), finish = Promise.withResolvers<RecordedPass>();
 const first = runRecordedPass(root, request, () => { entered.resolve(undefined); return finish.promise; });
 await entered.promise;
 try {
  await expect(runRecordedPass(root, declined, neverLaunch)).rejects.toThrow(WorkerNotLaunched);
  await expect(lookupRecordedPass(root, declined)).rejects.toThrow(WorkerNotLaunched);
  await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(/active/);
  expect(await lookupRecordedPass(root, request)).toBeNull();
 } finally { finish.resolve(result(request)); await first; }
 expect(await lookupRecordedPass(root, request)).toEqual(result(request));
 await expect(runRecordedPass(root, declined, neverLaunch)).rejects.toThrow(WorkerNotLaunched);
 await expect(lookupRecordedPass(root, { ...declined, prompt: "changed" })).rejects.toThrow(/conflict/);
 const next = { ...request, jobId: randomUUID() };
 expect(await runRecordedPass(root, next, async () => result(next, 2))).toEqual(result(next, 2));
 expect(await runRecordedPass(root, next, neverLaunch)).toEqual(result(next, 2));
});

test("confirmed prelaunch refusal frees the slot but permanently binds the refused identity", async () => {
 const { root, request } = await fixture();
 await expect(runRecordedPass(root, request, async () => { throw new WorkerNotLaunched("private budget reason"); })).rejects.toThrow(WorkerNotLaunched);
 const next = { ...request, jobId: randomUUID(), generation: request.generation + 1 };
 expect(await runRecordedPass(root, next, async () => result(next))).toEqual(result(next));
 await expect(lookupRecordedPass(root, request)).rejects.toThrow(WorkerNotLaunched);
 await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(WorkerNotLaunched);
 await expect(runRecordedPass(root, { ...request, prompt: "changed" }, neverLaunch)).rejects.toThrow(/conflict/);
 expect((await readFile(file(root))).toString()).not.toContain("private");
});

test("crashing after admission keeps the slot reserved across restart", async () => {
 const { root, request } = await fixture();
 const child = Bun.spawn([process.execPath, "-e", `
  import { runRecordedPass } from "./src/remote-test/worker-ledger.ts";
  await runRecordedPass(process.argv[1], JSON.parse(process.argv[2]), async () => process.exit(42));
 `, root, JSON.stringify(request)], { stderr: "inherit" });
 expect(await child.exited).toBe(42);
 await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(/active/);
 await expect(runRecordedPass(root, { ...request, jobId: randomUUID() }, neverLaunch)).rejects.toThrow(/busy/);
});

test("a rejected launch or unverified response requires intervention and cannot expose a result", async () => {
 for (const rejected of [true, false]) {
  const { root, request } = await fixture();
  await expect(runRecordedPass(root, request, async () => {
   if (rejected) throw Error("private failure");
   return { ...result(request), bundle: Buffer.from("mismatch") };
  })).rejects.toThrow();
  await expect(lookupRecordedPass(root, request)).rejects.toThrow(/uncertain/);
  await expect(runRecordedPass(root, { ...request, jobId: randomUUID() }, neverLaunch)).rejects.toThrow(/busy/);
  expect((await readFile(file(root))).toString()).not.toContain("private");
 }
});

test("a scope fences older generations across changes in HEAD, without blocking independent nodes", async () => {
 const { root, request } = await fixture();
 await runRecordedPass(root, request, async () => result(request));
 for (const change of [{ prompt: "changed" }, { executorId: "another" }, { scopeId: digest("different") }, { generation: 3 }]) {
  await expect(lookupRecordedPass(root, { ...request, ...change })).rejects.toThrow(/conflict|executor/);
  await expect(runRecordedPass(root, { ...request, ...change }, neverLaunch)).rejects.toThrow(/conflict|executor/);
 }
 const next = { ...request, jobId: randomUUID(), generation: 3, recordedBase: "d".repeat(40) };
 await runRecordedPass(root, next, async () => result(next));
 await expect(lookupRecordedPass(root, request)).rejects.toThrow(/stale/);
 await expect(runRecordedPass(root, { ...request, jobId: randomUUID() }, neverLaunch)).rejects.toThrow(/stale/);
 const independent = { ...request, jobId: randomUUID(), scopeId: digest("another") };
 expect(await runRecordedPass(root, independent, async () => result(independent))).toEqual(result(independent));
});

test("refuses expired requests and corrupt stored bytes", async () => {
 const { root, request } = await fixture();
 const expired = { ...request, jobId: randomUUID(), deadlineMs: 1 };
 await expect(runRecordedPass(root, expired, neverLaunch)).rejects.toThrow(/expired/);
 await expect(lookupRecordedPass(root, expired)).rejects.toThrow(/refused/);
 await expect(runRecordedPass(root, { ...request, jobId: expired.jobId }, neverLaunch)).rejects.toThrow(/conflict/);
 await runRecordedPass(root, request, async () => result(request));
 const db = new Database(file(root));
 try { db.run("UPDATE passes SET bundle=?", [Buffer.from("tampered")]); } finally { db.close(); }
 await expect(lookupRecordedPass(root, request)).rejects.toThrow(/mismatch/);
 await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(/mismatch/);
});

test("refuses non-private or linked ledger storage", async () => {
 const { root, request } = await fixture();
 await chmod(root, 0o755);
 await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(/private/);
 await chmod(root, 0o700);
 const other = await fixture();
 await symlink(join(other.root, "target"), file(root));
 await expect(runRecordedPass(root, request, neverLaunch)).rejects.toThrow(/ELOOP|symlink|symbolic/i);
});

test("simultaneous first submissions launch a single pass, even on a new ledger", async () => {
 const { root, request } = await fixture();
 let launches = 0;
 const submit = () => runRecordedPass(root, request, async () => {
  launches++;
  return result(request);
 });
 const outcomes = await Promise.all([submit(), submit()]);
 expect(launches).toBe(1);
 expect(outcomes).toEqual([result(request), result(request)]);
});

test("an unchanged worker can complete without a bundle, but cannot return unbound changes", async () => {
 const { root, request } = await fixture();
 const pass = result(request);
 const unchanged = { bundle: null, receipt: { ...pass.receipt, workerHead: request.recordedBase, returnDigest: null } };
 expect(await runRecordedPass(root, request, async () => unchanged)).toEqual(unchanged);
 const next = { ...request, jobId: randomUUID() };
 const extra = result(next);
 extra.receipt.workerHead = next.recordedBase;
 await expect(runRecordedPass(root, next, async () => extra)).rejects.toThrow(/uncertain/);
});
