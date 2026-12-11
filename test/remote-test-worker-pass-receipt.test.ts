import { describe, expect, test } from "bun:test";
import { validateWorkerPassReceipt, WorkerPassReceiptSchema } from "../src/remote-test/worker-pass-receipt.ts";

const digest = (char: string) => "sha256:" + char.repeat(64);
const binding = {
 jobId: "6568caa6-e10c-4001-87e0-88b91c741a0e", generation: 3, executorId: "worker-1",
 sourceDigest: digest("a"), requestDigest: digest("b"), returnDigest: digest("c"),
};
const measurements = { startMs: 1, cloneMs: 2, dependencyMs: 3, workerMs: 4, returnMs: 0, peakMemoryBytes: null };
const receipt = {
 version: 1 as const, ...binding, workerHead: "d".repeat(40), code: 0, measurements,
 egress: { upstreamHost: "api.openai.com", requests: 1, bytes: 43, refused: 0 },
};

describe("worker pass receipt", () => {
 test("preserves measured zero and unavailable values for every observation", () => {
  expect(validateWorkerPassReceipt(receipt, binding)).toEqual(receipt);
  for (const key of Object.keys(measurements)) {
   for (const value of [null, 0]) {
    const observed = { ...receipt, measurements: { ...measurements, [key]: value } };
    expect(validateWorkerPassReceipt(observed, binding)).toEqual(observed);
   }
   for (const value of [undefined, -1, 0.5, Number.MAX_SAFE_INTEGER + 1]) {
    expect(WorkerPassReceiptSchema.safeParse({ ...receipt, measurements: { ...measurements, [key]: value } }).success).toBe(false);
   }
  }
 });

 test("accepts optional readiness timing separately from dependency preparation", () => {
  for (const readinessMs of [0, 12, null]) {
   const input = { ...receipt, measurements: { ...measurements, dependencyMs: null, readinessMs } };
   expect(validateWorkerPassReceipt(input, binding)).toEqual(input);
  }
  expect(WorkerPassReceiptSchema.safeParse({ ...receipt, measurements: { ...measurements, readinessMs: -1 } }).success).toBe(false);
 });

 test("requires the worker head on successful receipts", () => {
  expect(() => validateWorkerPassReceipt({ ...receipt, workerHead: null }, binding)).toThrow();
 });

 test("binds the job, generation, executor, source, request and exact returned bytes", () => {
  for (const change of [{ jobId: "cfa461e9-477c-4481-b98e-d99dcba454cf" }, { generation: 4 }, { executorId: "other" },
   { sourceDigest: digest("d") }, { requestDigest: digest("d") }, { returnDigest: digest("d") }, { returnDigest: null }]) {
   expect(() => validateWorkerPassReceipt(receipt, { ...binding, ...change })).toThrow();
  }
  const unchanged = { ...receipt, returnDigest: null };
  expect(validateWorkerPassReceipt(unchanged, { ...binding, returnDigest: null })).toEqual(unchanged);
  expect(() => validateWorkerPassReceipt(unchanged, binding)).toThrow();
 });

 test("refuses malformed identity, unknown fields, incomplete accounting and invalid outcomes", () => {
  for (const change of [{ version: 2 }, { generation: 0 }, { jobId: "invalid" }, { executorId: "" }, { sourceDigest: "bad" },
   { workerHead: "deadbeef" }, { code: -1 }, { code: 256 }, { token: "secret" }, { measurements: { ...measurements, extra: 0 } },
   { egress: undefined }, { egress: { ...receipt.egress, refused: -1 } }, { egress: { ...receipt.egress, token: "secret" } }]) {
   expect(WorkerPassReceiptSchema.safeParse({ ...receipt, ...change }).success).toBe(false);
  }
  const failed = { ...receipt, code: 1, workerHead: null, returnDigest: null };
  expect(validateWorkerPassReceipt(failed, { ...binding, returnDigest: null })).toEqual(failed);
 });
});
