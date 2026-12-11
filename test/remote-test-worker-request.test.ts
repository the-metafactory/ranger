import { describe, expect, test } from "bun:test";
import { workerRequestDigest } from "../src/remote-test/worker-ledger.ts";
import { SSH_LIMITS } from "../src/remote-test/ssh-protocol.ts";
import { WorkerRequestSchema, WorkerSshTargetSchema, type WorkerRequest } from "../src/remote-test/worker-request.ts";

const identity = { executorId: "box-1", repository: "github:github.com/example/project" };
const target = { ...identity, target: "runner@box-1", remoteCli: "/opt/bin/ranger", remoteConfig: "/etc/ranger/worker.json" };
const request: WorkerRequest = {
 ...identity, scopeId: "sha256:" + "e".repeat(64), version: 1, jobId: "f0e583bb-8123-43fb-b743-4d7c785d20df", generation: 1,
 base: "release/été", recordedBase: "a".repeat(40), fetchedBaseTip: "b".repeat(40),
 author: { name: "Ranger Bot", email: "ranger[bot]@example.org" },
 sourceDigest: "sha256:" + "f".repeat(64), sourceBytes: SSH_LIMITS.bundleBytes,
 prompt: "Inspect the changes.\nReport the results.", deadlineMs: 2_000_000_000_000,
};

describe("worker pass request", () => {
 test("a saved v1 digest stays stable and explicit blocked-report support changes it", () => {
  const legacy = "sha256:f15744aa40b9eba605a452ea7df16ad8a7b7867d80a0dee0730180bb55a07e0d";
  expect(workerRequestDigest(request)).toBe(legacy);
  const current = WorkerRequestSchema.parse({ ...request, acceptsBlockedReport: true });
  expect(workerRequestDigest(current)).not.toBe(legacy);
  for (const value of [false, 1, "true", null]) {
   expect(WorkerRequestSchema.safeParse({ ...request, acceptsBlockedReport: value }).success).toBe(false);
  }
 });

 test("round-trips both a fetched base and an absent tip", () => {
  for (const fetchedBaseTip of [request.fetchedBaseTip, null]) {
   const value = { ...request, fetchedBaseTip };
   expect(WorkerRequestSchema.parse(JSON.parse(JSON.stringify(value)))).toEqual(value);
  }
 });

 test("rejects malformed identities and source bindings", () => {
  for (const change of [
   { version: 2 }, { jobId: "not-a-job" }, { jobId: "00000000-0000-0000-0000-000000000000" },
   { scopeId: undefined }, { scopeId: "bad" }, { generation: 0 }, { generation: 1.5 }, { generation: Number.MAX_SAFE_INTEGER + 1 },
   { executorId: "../box" }, { repository: "owner/repo" }, { repository: "github:github.com/x/../project" },
   { base: "--config" }, { base: "feature/../main" }, { base: "HEAD" }, { base: "release.lock" },
   { recordedBase: "abc" }, { fetchedBaseTip: "0".repeat(64) }, { fetchedBaseTip: undefined },
   { author: { ...request.author, name: "bad\nname" } }, { author: { ...request.author, email: "a@b\0c" } },
   { author: { ...request.author, email: "nobody" } }, { author: { ...request.author, name: "   " } },
   { sourceDigest: "a".repeat(64) }, { sourceDigest: "sha256:" + "g".repeat(64) },
   { sourceBytes: 0 }, { sourceBytes: SSH_LIMITS.bundleBytes + 1 }, { deadlineMs: -1 },
   { prompt: " " }, { prompt: "a\0b" },
  ]) expect(WorkerRequestSchema.safeParse({ ...request, ...change }).success).toBe(false);
 });

 test("counts encoded JSON, including escaping and the terminating newline", () => {
  const bytes = Buffer.byteLength(JSON.stringify({ ...request, prompt: "" }) + "\n");
  const prompt = "x".repeat(SSH_LIMITS.headerBytes - bytes);
  expect(WorkerRequestSchema.safeParse({ ...request, prompt }).success).toBe(true);
  for (const oversized of [prompt + "a", "é".repeat(prompt.length), '"'.repeat(prompt.length)]) {
   expect(WorkerRequestSchema.safeParse({ ...request, prompt: oversized }).success).toBe(false);
  }
 });

 test("refuses job-selected endpoints, credentials and unrecognized fields", () => {
  for (const field of ["target", "remoteCli", "remoteConfig", "timeoutSeconds", "token", "credentials", "extra"]) {
   expect(WorkerRequestSchema.safeParse({ ...request, [field]: "extra" }).success).toBe(false);
  }
  expect(WorkerRequestSchema.safeParse({ ...request, author: { ...request.author, token: "extra" } }).success).toBe(false);
 });
});

describe("worker SSH target", () => {
 test("operator owns the target and can bound its timeout", () => {
  expect(WorkerSshTargetSchema.parse(target)).toEqual({ ...target, timeoutSeconds: 3600 });
  expect(WorkerSshTargetSchema.parse({ ...target, timeoutSeconds: 7200 }).timeoutSeconds).toBe(7200);
  for (const change of [
   { target: "-oProxyCommand" }, { target: "box one" }, { remoteCli: "ranger" }, { remoteConfig: "/a\nb" },
   { timeoutSeconds: 0 }, { timeoutSeconds: 7201 }, { executorId: "" }, { repository: "owner/repo" },
   { credentials: "extra" }, { profiles: [] },
  ]) expect(WorkerSshTargetSchema.safeParse({ ...target, ...change }).success).toBe(false);
 });
});
