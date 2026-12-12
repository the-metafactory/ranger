import { afterEach, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { chmod, mkdtemp, readFile, readdir, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkerDatabase, workerBundleDigest, workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import { WorkerRequestSchema } from "../src/remote-test/worker-request.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

async function fixture({ code = 0, acceptsBlockedReport = false, pending = true } = {}) {
 const root = await mkdtemp(join(tmpdir(), "ranger-worker-status-"));
 roots.push(root);
 const target = {
  executorId: "private-executor", repository: "github:github.com/example/project",
  target: "private-target", remoteCli: "/private-cli", remoteConfig: "/private-config",
 };
 const jobId = randomUUID();
 const sourceDigest = workerBundleDigest(Buffer.from("source"));
 const request = WorkerRequestSchema.parse({
  ...(acceptsBlockedReport ? { acceptsBlockedReport: true } : {}),
  version: 1, jobId, generation: 4, scopeId: workerBundleDigest(Buffer.from("scope")), sourceDigest, sourceBytes: 6,
  base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null, executorId: target.executorId, repository: target.repository,
  prompt: "private-prompt", author: { name: "Bot", email: "bot@example.org" }, deadlineMs: 1,
 });
 const bundle = Buffer.from("private-bundle");
 const receipt = {
  version: 1, jobId, generation: request.generation, executorId: target.executorId, sourceDigest, requestDigest: workerRequestDigest(request),
  returnDigest: code ? null : workerBundleDigest(bundle), workerHead: code ? null : "b".repeat(40), code,
  measurements: { startMs: 1, cloneMs: 2, dependencyMs: 3, workerMs: 4, returnMs: 5, peakMemoryBytes: 6 },
  egress: { upstreamHost: "private-model.example.com", requests: 1, bytes: 42, refused: 0 },
 };
 if (pending) {
  const db = await openWorkerDatabase(root, "worker-submissions.sqlite");
  try {
   db.run("CREATE TABLE pending (scope TEXT PRIMARY KEY, job TEXT NOT NULL, digest TEXT NOT NULL) STRICT");
   db.query("INSERT INTO pending VALUES (?,?,?)").run(request.scopeId, jobId, receipt.requestDigest);
  } finally { db.close(); }
 }
 const config = join(root, "private-target.json");
 const requestPath = join(root, jobId + ".request.json");
 const receiptPath = join(root, jobId + ".receipt.json");
 const wirePath = join(root, "wire");
 const replyPath = join(root, "reply");
 await writeFile(config, JSON.stringify(target), { mode: 0o600 });
 await writeFile(requestPath, JSON.stringify(request), { mode: 0o600 });
 await writeFile(replyPath, JSON.stringify({ receipt, bundle: code ? null : bundle.toString("base64") }));
 await writeFile(join(root, "ssh"), `#!${process.execPath}
await Bun.write(${JSON.stringify(wirePath)}, await Bun.stdin.arrayBuffer());
process.stderr.write("private-log");
process.stdout.write(await Bun.file(${JSON.stringify(replyPath)}).text());
`, { mode: 0o700 });
 const run = async (id: string = jobId) => {
  const child = Bun.spawn([process.execPath, "src/cli.ts", "remote-test", "worker-status",
   "--config", config, "--state-root", root, "--job", id],
   { env: { ...process.env, PATH: root }, stdout: "pipe", stderr: "pipe" });
  const [status, stdout, stderr] = await Promise.all([child.exited, new Response(child.stdout).text(), new Response(child.stderr).text()]);
  expect(stdout + stderr).not.toContain("private-");
  expect(stdout + stderr).not.toContain(bundle.toString("base64"));
  return { status, stdout, stderr };
 };
 return { root, target, config, jobId, request, receipt, requestPath, receiptPath, wirePath, replyPath, run };
}

test("worker-status sends only the exact saved header and reports the sanitized receipt even after expiry", async () => {
 for (const code of [0, 7]) {
  const f = await fixture({ code });
  const { status, stdout, stderr } = await f.run();
  expect(status).toBe(code === 0 ? 0 : 1);
  expect(stderr).toBe("");
  expect(await readFile(f.wirePath, "utf8")).toBe(JSON.stringify(f.request) + "\n");
  expect(JSON.parse(await readFile(f.receiptPath, "utf8"))).toEqual(f.receipt);
  const { executorId: _executor, ...summary } = f.receipt;
  expect(JSON.parse(stdout)).toEqual({ ...summary, egress: { requests: 1, refused: 0, bytes: 42 } });
  expect((await readdir(f.root)).some(file => file.endsWith(".bundle"))).toBe(false);
 }
});

test("bad job IDs, unsafe config and identity mismatches never contact SSH", async () => {
 const f = await fixture();
 const reject = async (id?: string) => {
  const result = await f.run(id);
  expect(result.status).toBe(1);
  expect(result.stdout).toBe("");
  expect(await Bun.file(f.wirePath).exists()).toBe(false);
 };
 await reject("../" + f.jobId);
 await writeFile(f.config, JSON.stringify({ ...f.target, executorId: "other" }));
 await reject();
 await writeFile(f.config, JSON.stringify(f.target));
 await chmod(f.config, 0o644);
 await reject();
 await chmod(f.config, 0o600);
 await writeFile(f.requestPath, JSON.stringify({ ...f.request, jobId: randomUUID() }));
 await reject();
 await rm(f.config);
 await symlink(f.requestPath, f.config);
 await reject();
});

test("worker-status withholds peer diagnostics and never publishes a mismatched receipt", async () => {
 const f = await fixture({ code: 1 });
 await writeFile(f.replyPath, JSON.stringify({ receipt: { ...f.receipt, generation: 3 }, bundle: null }));
 const result = await f.run();
 expect(result.status).toBe(1);
 expect(result.stdout).toBe("");
 expect(await Bun.file(f.receiptPath).exists()).toBe(false);
 expect(await Bun.file(f.wirePath).exists()).toBe(true);
});

test("worker-status distinguishes a verified refusal from an uncertain request", async () => {
 const f = await fixture();
 await writeFile(f.replyPath, JSON.stringify({ refused: true, requestDigest: workerRequestDigest(f.request) }));
 expect(await f.run()).toEqual({ status: 1, stdout: "", stderr: "Worker request refused before launch.\n" });
 await writeFile(f.replyPath, JSON.stringify({ refused: true, requestDigest: f.request.sourceDigest }));
 const result = await f.run();
 expect(result.status).toBe(1);
 expect(result.stdout).toBe("");
 expect(result.stderr).toContain("Worker status unavailable");
});

test("worker-status flags a blocked pass without printing its private ruling", async () => {
 const f = await fixture({ acceptsBlockedReport: true });
 const receipt = { ...f.receipt, workerHead: f.request.recordedBase, returnDigest: null,
  blockedReport: "private-reason\nGap: ruling security\nResume condition: private-decision" };
 await writeFile(f.replyPath, JSON.stringify({ receipt, bundle: null }));
 const { status, stdout } = await f.run();
 expect(status).toBe(0);
 expect(JSON.parse(stdout)).toMatchObject({ blocked: true });
 expect(JSON.parse(await readFile(f.receiptPath, "utf8"))).toEqual(receipt);
});

test("worker-status rejects a blocked receipt for an older request without changing its saved header", async () => {
 const f = await fixture();
 const receipt = { ...f.receipt, workerHead: f.request.recordedBase, returnDigest: null,
  blockedReport: "private-reason\nGap: ruling contract\nResume condition: private-decision" };
 await writeFile(f.replyPath, JSON.stringify({ receipt, bundle: null }));
 const result = await f.run();
 expect(result.status).toBe(1);
 expect(result.stdout).toBe("");
 expect(await readFile(f.wirePath, "utf8")).toBe(JSON.stringify(f.request) + "\n");
 expect(await Bun.file(f.receiptPath).exists()).toBe(false);
});

test("legacy status refuses a redirected request before SSH and preserves repeat lookup after release", async () => {
 const f = await fixture();
 const redirect = async () => {
  await writeFile(f.requestPath, JSON.stringify({ ...f.request, executorId: "elsewhere" }));
  await writeFile(f.config, JSON.stringify({ ...f.target, executorId: "elsewhere" }));
  expect((await f.run()).status).toBe(1);
  expect(await Bun.file(f.wirePath).exists()).toBe(false);
 };
 await redirect();
 await writeFile(f.requestPath, JSON.stringify(f.request));
 await writeFile(f.config, JSON.stringify(f.target));
 for (let i = 0; i < 2; i++) {
  expect((await f.run()).status).toBe(0);
  expect(await readFile(f.wirePath, "utf8")).toBe(JSON.stringify(f.request) + "\n");
  await rm(f.wirePath);
 }
 await redirect();
});

test("a saved request alone cannot authorize sending a private header", async () => {
 const f = await fixture({ pending: false });
 expect((await f.run()).status).toBe(1);
 expect(await Bun.file(f.wirePath).exists()).toBe(false);
});
