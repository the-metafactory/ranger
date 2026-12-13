import { afterEach, expect, test } from "bun:test";
import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { acquireCapacity } from "../src/remote-test/capacity.ts";
import { executeRemoteTest } from "../src/remote-test/executor.ts";
import { type ReceiverMode, serveWorker } from "../src/remote-test/worker-receiver.ts";
import { WORKER_RESULT_MARKER } from "../src/remote-test/worker-container.ts";
import { workerBundleDigest } from "../src/remote-test/worker-ledger.ts";
import type { AppleReceiverDeps } from "../src/remote-test/apple-receiver.ts";

const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
const digest = (data: string) => createHash("sha256").update(data).digest("hex");

const modes: ReceiverMode[] = ["standard", "worker-only", "unix"];

function fixture(mode: ReceiverMode = "standard") {
 const workerOnly = mode !== "standard";
 const root = realpathSync(mkdtempSync(join(tmpdir(), "apple-peer-")));
 roots.push(root);
 const save = (name: string, text: string, mode = 0o600) => {
  const path = join(root, name);
  writeFileSync(path, text, { mode });
  return path;
 };
 const source = Buffer.from("local source");
 const now = Date.now();
 const executorId = "box", repository = "github:github.com/example/demo";
 const request = {
  version: 1, jobId: randomUUID(), scopeId: workerBundleDigest(source), generation: 1, executorId, repository,
  base: "main", recordedBase: "a".repeat(40), fetchedBaseTip: null, author: { name: "Example", email: "test@example.com" },
  sourceDigest: workerBundleDigest(source), sourceBytes: source.length, prompt: "fixture", deadlineMs: now + 120000,
  requiresSharedSlot: true, capacityObservedAt: now, capacityValidUntil: now + 30000,
 };
 const projectId = "proj_worker";
 const budget = { projectId, hardLimitEnforced: true, limitUsd: 20, spentUsd: 1, readAt: now, periodStart: now-1000, resetsAt: now+120000 };
 const imageReference = "localhost/worker@sha256:" + digest("runtime");
 const worker = {
  version: 1, runtime: "apple", capacityDirectory: root, imageReference, projectId, credentialFile: save("key", "sk-local-test"),
  socketDirectory: join(root, "s"), budgetCommand: [process.execPath, "-e", "console.log(" + JSON.stringify(JSON.stringify(budget)) + ")"], timeoutSeconds: 60,
 };
 const lane = { executorId, jobsRoot: join(root,"jobs"), capacityDirectory: root, profiles: [{
  imageReference, lockFile: "bun.lock", profile: { version: 1, profileId: "unit-v1", profileDigest: workerBundleDigest(source),
   lockDigest: workerBundleDigest(source), imageDigest: "sha256:" + digest("runtime"), platform: "linux-arm64", commands: [["bun","test"],["bunx","tsc","--noEmit"]] },
 }] };
 if (!workerOnly) mkdirSync(lane.jobsRoot, { mode: 0o700 });
 const apple = {
  enabled: true, helper: save("helper", "fixture", 0o500), helperSha256: digest("fixture"),
  manifest: save("manifest", "{}"), manifestSha256: digest("{}"),
  ...(workerOnly ? { workerOnly: true, capacityDirectory: root } : { testConfigFile: save("lane", JSON.stringify(lane)) }),
  ...(mode === "unix" && { transport: "unix" }),
  healthUrls: ["http://127.0.0.1:1/", "http://127.0.0.1:1/contract"],
 };
 const receiver = { executorId, repository, stateRoot: root, configFile: save("worker", JSON.stringify(worker)), apple };
 const slot = join(root, "ranger-active");
 const events: string[] = [];
 const deps: AppleReceiverDeps = {
  async admission() { events.push("capacity"); return { capacityValidUntil: now + 20000 }; },
  framework() { return {
   async preflight() { events.push("preflight"); },
   async run(input) {
    events.push("guest");
    expect(input.validUntil).toBe(now + 20000);
    expect(input.program).not.toContain("sk-local-test");
    if (workerOnly) expect(await acquireCapacity(root)).toBeNull();
    else {
     const { commands: _, ...profile } = lane.profiles[0].profile;
     const job = { ...profile, jobId: randomUUID(), correlationId: randomUUID(), repositoryId: repository,
      commitDigest: request.recordedBase, treeDigest: "b".repeat(40), bundleDigest: request.sourceDigest,
      deadline: request.deadlineMs, generation: 1 };
     await expect(executeRemoteTest({ job, config: lane, bundlePath: join(root, "unread") },
      { launcher: async () => { throw Error("test engine must not launch"); } })).rejects.toThrow("executor is busy");
    }
    writeFileSync(join(input.workDir, input.returnFile), "result");
    const probe = { agent: "codex", checks: { dns: { observed: "fail", detail: "refused" }, tcp: { observed: "fail", detail: "refused" }, forge: { observed: "fail", detail: "refused" }, model: { observed: "succeed", detail: null } } };
    return { code: 0, stdout: WORKER_RESULT_MARKER + " " + JSON.stringify({ status: "ran", exitCode: 0, head: "c".repeat(40), probe }) };
   },
  }; },
 };
 const run = (change = {}, lookup = false, entry = mode) => {
  async function* chunks() { yield Buffer.from(JSON.stringify({ ...request, ...change })+"\n"); if (!lookup) yield source; }
  return serveWorker(chunks(), receiver, undefined, deps, entry);
 };
 return { run, apple, worker, receiver, lane, events, slot, deps, root, save };
}

test.each(modes)("Apple receiver holds the slot and replays the recorded result (%s)", async mode => {
 const f = fixture(mode);
 const reply = await f.run();
 expect(reply.receipt).toMatchObject({ code: 0, workerHead: "c".repeat(40), cleanupConfirmed: true, returnDigest: workerBundleDigest(Buffer.from("result")) });
 expect(reply.bundle).toBe(Buffer.from("result").toString("base64"));
 expect(JSON.stringify(reply)).not.toContain("sk-local-test");
 expect(existsSync(f.slot)).toBe(false);
 expect(await f.run({}, true)).toEqual(reply);
 expect(f.events).toEqual(["capacity", "preflight", "guest"]);
});

const commonFaults = ["wrong engine", "pin", "unplaced", "no budget", "full slot", "expired", "missing key", "public key file", "empty key", "broken config"];
for (const mode of modes) {
 const faults = mode !== "standard" ? ["slot mismatch"] : ["rollback", "other slot", "other executor"];
 test.each([...commonFaults, ...faults])(`Apple receiver (${mode}) refuses %s without a guest or fallback`, async fault => {
  const f = fixture(mode);
  if (fault === "slot mismatch") Object.assign(f.apple, { capacityDirectory: join(f.root, "other") });
  if (fault === "rollback") Reflect.deleteProperty(f.receiver, "apple");
  if (fault === "wrong engine") f.save("worker", JSON.stringify({ ...f.worker, runtime: "podman" }));
  if (fault === "pin") f.apple.helperSha256 = digest("other");
  if (fault === "other slot") f.save("lane", JSON.stringify({ ...f.lane, capacityDirectory: join(f.root, "elsewhere") }));
  if (fault === "other executor") f.save("lane", JSON.stringify({ ...f.lane, executorId: "other" }));
  if (fault === "no budget") f.save("worker", JSON.stringify({ ...f.worker, budgetCommand: undefined }));
  if (fault === "missing key") rmSync(f.worker.credentialFile);
  if (fault === "public key file") chmodSync(f.worker.credentialFile, 0o644);
  if (fault === "empty key") f.save("key", "");
  if (fault === "broken config") f.save("worker", "{");
  if (fault === "expired") f.deps.admission = async () => ({ capacityValidUntil: Date.now()-1 });
  const held = fault === "full slot" ? await acquireCapacity(f.root) : null;
  const change = fault === "unplaced" ? { requiresSharedSlot: undefined, capacityObservedAt: undefined, capacityValidUntil: undefined } : {};
  try {
   const reply = await f.run(change);
   expect(reply).toMatchObject({ refused: true });
   expect(await f.run(change, true)).toEqual(reply);
   expect(f.events).not.toContain("guest");
   expect(existsSync(f.slot)).toBe(!!held);
  } finally { await held?.release(); }
 });
}

test.each(modes)("unacknowledged stop holds the slot and the ledger fences a replacement (%s)", async mode => {
 const f = fixture(mode);
 f.deps.framework = () => ({ async preflight() {}, async run() { throw Error("interrupted"); } });
 await expect(f.run()).rejects.toThrow("uncertain");
 expect(existsSync(f.slot)).toBe(true);
 expect(await acquireCapacity(f.root)).toBeNull();
 renameSync(f.slot, join(f.root, "held-fixture"));
 f.events.length = 0;
 expect(await f.run({ jobId: randomUUID(), generation: 2 })).toMatchObject({ refused: true, reason: "busy" });
 expect(f.events).toEqual([]);
 expect(existsSync(f.slot)).toBe(false);
});

test.each(modes)("only the configured entry accepts %s admission and replay", async mode => {
 const f = fixture(mode);
 const others = modes.filter(other => other !== mode);
 for (const other of others) await expect(f.run({}, false, other)).rejects.toThrow("receiver mode");
 expect(f.events).toEqual([]);
 expect((await f.run()).receipt?.code).toBe(0);
 for (const other of others) await expect(f.run({}, true, other)).rejects.toThrow("receiver mode");
 if (mode !== "standard") {
  Reflect.deleteProperty(f.receiver, "apple");
  await expect(f.run({}, true)).rejects.toThrow("receiver mode");
 }
});

test.each(["mixed", "unknown transport", "missing slot", "missing opt-in", "false opt-in"] as const)("worker-only policy refuses %s", async fault => {
 const f = fixture("worker-only");
 if (fault === "unknown transport") Object.assign(f.apple, { transport: "other" });
 if (fault === "mixed") Object.assign(f.apple, { testConfigFile: join(f.root, "lane") });
 if (fault === "missing slot") Reflect.deleteProperty(f.apple, "capacityDirectory");
 if (fault === "missing opt-in") Reflect.deleteProperty(f.apple, "workerOnly");
 if (fault === "false opt-in") Object.assign(f.apple, { workerOnly: false });
 await expect(f.run()).rejects.toThrow();
 expect(f.events).toEqual([]);
 expect(existsSync(f.slot)).toBe(false);
});
