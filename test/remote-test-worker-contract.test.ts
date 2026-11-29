import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isolatedContainerFlags } from "../src/remote-test/executor.ts";
import { REMOTE_TEST_LIMITS } from "../src/remote-test/profiles.ts";
import type { RemoteTestJob, RemoteTestReceipt } from "../src/remote-test/contract.ts";
import {
 WORKER_IMAGE_DEFINITION, WORKER_USER, validateWorkerBuildArgs, validateWorkerJob, validateWorkerProfile, validateWorkerReceipt, workerReceipt, workerReceiptIdentity,
 type WorkerJob,
} from "../src/remote-test/worker-contract.ts";

const digest = (hex: string) => `sha256:${hex.repeat(64)}`;
const profile = () => ({
 version: 1, profileId: "worker-v1", profileDigest: digest("a"), lockDigest: digest("b"), imageDigest: digest("c"),
 platform: "linux-arm64", agents: ["pi", "codex"], tools: ["bun", "git", "pi", "codex"],
});
const identity = (): RemoteTestJob => ({
 version: 1, jobId: "6c7e8091-1234-4234-8234-123456789abc", correlationId: "8c7e8091-1234-4234-8234-123456789abc",
 repositoryId: "github:github.com/the-metafactory/ranger", commitDigest: "d".repeat(40), treeDigest: "e".repeat(40),
 bundleDigest: digest("f"), profileId: "worker-v1-pi", profileDigest: digest("a"), lockDigest: digest("b"), imageDigest: digest("c"),
 platform: "linux-arm64", deadline: 1_900_000_000_000, generation: 1,
});
const job = (): WorkerJob => ({ version: 1, agent: "pi", identity: identity() });
const receipt = (): RemoteTestReceipt => ({ version: 1, identity: identity(), executorId: "executor-1", status: "passed", completedAt: 1_899_999_999_000, exitCode: 0 });

describe("worker job, profile and receipt contract", () => {
 test("accepts a job bound to the operator profile", () => {
  expect(validateWorkerJob(job(), profile())).toEqual(job());
 });

 const others = { commitDigest: "1".repeat(40), treeDigest: "2".repeat(40), imageDigest: digest("9"), lockDigest: digest("8") };
 test.each(Object.keys(others) as (keyof typeof others)[])("a receipt for another %s is refused", field => {
  const other: RemoteTestReceipt = { ...receipt(), identity: { ...identity(), [field]: others[field] } };
  expect(() => workerReceipt(job(), other)).toThrow();
 });

 test("the receipt records commit, tree, image and lock identities", () => {
  const made = workerReceipt(job(), receipt());
  expect(workerReceiptIdentity(made)).toEqual({ commitDigest: "d".repeat(40), treeDigest: "e".repeat(40), imageDigest: digest("c"), lockDigest: digest("b") });
  expect(validateWorkerReceipt(made, job())).toEqual(made);
 });

 test("a receipt for another agent is refused", () => {
  expect(() => validateWorkerReceipt(workerReceipt(job(), receipt()), { ...job(), agent: "codex" })).toThrow("agent");
 });

 test("a passed pi receipt cannot be wrapped for codex", () => {
  expect(() => workerReceipt({ ...job(), agent: "codex" }, receipt())).toThrow("not bound to agent");
  const forged = { ...workerReceipt(job(), receipt()), agent: "codex" };
  expect(() => validateWorkerReceipt(forged, { ...job(), agent: "codex" })).toThrow("not bound to agent");
 });

 test("a job whose image or lock differs from the profile is refused", () => {
  expect(() => validateWorkerJob({ ...job(), identity: { ...identity(), imageDigest: digest("1") } }, profile())).toThrow("imageDigest");
  expect(() => validateWorkerJob({ ...job(), identity: { ...identity(), lockDigest: digest("1") } }, profile())).toThrow("lockDigest");
 });

 test("unknown agents, extra fields and a profile without the required tools are refused", () => {
  expect(() => validateWorkerJob({ ...job(), agent: "claude" }, profile())).toThrow();
  expect(() => validateWorkerJob({ ...job(), extra: 1 }, profile())).toThrow();
  expect(() => validateWorkerProfile({ ...profile(), tools: ["bun", "git"] })).toThrow();
  expect(() => validateWorkerJob({ ...job(), agent: "codex" }, { ...profile(), agents: ["pi"] })).toThrow("does not offer");
 });
});

describe("worker build arguments", () => {
 const args = () => ({ BASE_IMAGE: `oven/bun@${digest("a")}`, BUN_VERSION: "1.3.14" as const, PI_PACKAGE: "@earendil/pi@1.2.3", CODEX_PACKAGE: "@openai/codex@0.4.5" });
 test("accepts a digest-pinned image and exact package versions", () => {
  expect(validateWorkerBuildArgs(args())).toEqual(args());
 });
 test.each([
  ["BASE_IMAGE", "oven/bun:latest"], ["BASE_IMAGE", "oven/bun:1.3.14"],
  ["PI_PACKAGE", "pi"], ["PI_PACKAGE", "@earendil/pi@latest"], ["CODEX_PACKAGE", "@openai/codex@^0.4.5"], ["CODEX_PACKAGE", "@openai/codex"],
  ["BUN_VERSION", "latest"],
 ])("rejects mutable %s %s", (key, value) => {
  expect(() => validateWorkerBuildArgs({ ...args(), [key]: value })).toThrow();
 });
});

describe("worker image", () => {
 const flags = isolatedContainerFlags({ cpuCores: REMOTE_TEST_LIMITS.cpuCores, memoryBytes: REMOTE_TEST_LIMITS.memoryBytes, pids: REMOTE_TEST_LIMITS.pids }, 60, WORKER_USER.uid, WORKER_USER.gid);
 const definition = readFileSync(WORKER_IMAGE_DEFINITION, "utf8");

 test("runs non-root, read-only, with every capability dropped", () => {
  expect(flags).toContain("--read-only");
  expect(flags).toContain("--cap-drop=ALL");
  expect(flags).toContain("--security-opt=no-new-privileges");
  expect(flags).toContain(`--user=${WORKER_USER.uid}:${WORKER_USER.gid}`);
 });

 test("the build stage rejects mutable package specs before bun add", () => {
  const check = /grep -Eq '([^']+)'/.exec(definition);
  expect(check).not.toBeNull();
  const re = new RegExp(check![1].replace(/\[0-9\]/g, "\\d"));
  expect(definition.indexOf("grep -Eq")).toBeLessThan(definition.indexOf("bun add --global"));
  expect(re.test("@openai/codex@0.1.2")).toBe(true);
  expect(re.test("@openai/codex@latest")).toBe(false);
  expect(re.test("@openai/codex@^0.1.2")).toBe(false);
 });

 test("the definition ends as the non-root user and pins its inputs", () => {
  expect(definition).toContain(`USER ${WORKER_USER.uid}:${WORKER_USER.gid}`);
  expect(definition.trimEnd().split("\n").filter(l => l.startsWith("USER")).at(-1)).toBe(`USER ${WORKER_USER.uid}:${WORKER_USER.gid}`);
  expect(definition).toMatch(/^ARG BASE_IMAGE$/m);
  expect(definition).toMatch(/^ARG PI_PACKAGE$/m);
  expect(definition).toMatch(/^ARG CODEX_PACKAGE$/m);
  expect(definition).toContain("ARG BUN_VERSION=1.3.14");
  expect(definition).toMatch(/--frozen-lockfile/);
  expect(definition).not.toMatch(/:latest/);
 });

 test("the definition carries Bun, Git, pi, codex and the offline dependency cache", () => {
  for (const needle of ["git", "PI_PACKAGE", "CODEX_PACKAGE", "/usr/local/bin/pi", "/usr/local/bin/codex", "/opt/ranger-dependencies", "pi --version", "codex --version"]) expect(definition).toContain(needle);
 });
});
